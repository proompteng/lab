import { Result } from 'effect'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { quantityScale } from '@/src/quantity'
import { before, type AuditSession } from '@/tools/reports/live-profitability/evidence'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'
import type { ClosedEpisode } from '@/tools/reports/live-profitability/live-profitability-audit-core'

// Previous position direction, then new direction. Only a known, negative same-name
// close is eligible. All labels come from the unchanged paper control.
const groups = ['BUY-BUY', 'BUY-SELL', 'SELL-BUY', 'SELL-SELL'] as const
type Group = (typeof groups)[number]
const rule = {
  version: 'bayn.jev.reentry.v1',
  sleeve: jevPrograms.JEV_V50.cohort,
  strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
  groups,
  historySessions: 20,
  maxSkippedPercent: 10,
  selection: 'largest-loss-excluding-worst-day',
  gap: 'archive-and-restart-unpaired',
  cost: 'retain-posted-fees-plus-1bp-each-side',
} as const
const digest = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
export const reentryPolicy = { ...rule, hash: digest(rule) }
interface Clocks {
  strategyProtocol: string | null
  available: ReadonlyMap<string, string | null>
  decisions: ReadonlyMap<string, string>
  nextOpen: string | null
}
const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n)
const perMicro = quantityScale * 1000n
const stress = (units: bigint) => (units + perMicro * 10000n - 1n) / (perMicro * 10000n)
const retained = (total: bigint, removed: bigint) => removed * 100n <= total * BigInt(rule.maxSkippedPercent)

export const measureReentries = (
  account: string,
  session: AuditSession,
  episodes: readonly ClosedEpisode[],
  clocks?: Clocks,
) => {
  const { calendar, date, fills } = session
  if (calendar === null || clocks === undefined || clocks.nextOpen === null || clocks.nextOpen.slice(0, 10) <= date)
    return null
  if (
    clocks.strategyProtocol !== rule.strategyProtocol ||
    session.entries.some((e) => e.sleeve !== rule.sleeve) ||
    session.openingPositions.some((p) => p.quantityAtoms !== '0')
  )
    return null
  const prior = new Map<string, { side: string; available: string; pnl: bigint }>()
  const closed = new Set<string>()
  const seen = new Set<string>()
  const buckets = groups.map((group) => ({ group, count: 0, pnl: 0n, units: 0n }))
  let total = 0n,
    gross = 0n,
    delayed = 0
  const rows = []
  // The audit emits round trips in fill order within each symbol, including partial exits.
  for (const { entry, entered, exited } of episodes) {
    const { id, symbol, side } = entry
    const decision = clocks.decisions.get(id)
    const first = entered[0]
    if (
      entry.sleeve !== rule.sleeve ||
      closed.has(id) ||
      first === undefined ||
      exited.length === 0 ||
      decision === undefined ||
      before(decision, calendar.openAt) ||
      !before(decision, first.at)
    )
      return null
    closed.add(id)
    const last = prior.get(symbol)
    const known = last !== undefined && before(last.available, decision)
    if (last !== undefined && !known) delayed++
    const bucket = known && last.pnl < 0n ? buckets.find((b) => b.group === last.side + '-' + side) : undefined
    let pnl = 0n,
      units = 0n,
      available = decision
    for (const fill of [...entered, ...exited]) {
      const recorded = clocks.available.get(fill.id)
      if (recorded == null || seen.has(fill.id) || fill.realizedMicros === null || !before(fill.at, calendar.closeAt))
        return null
      seen.add(fill.id)
      if (before(available, recorded)) available = recorded
      if (before(available, fill.at)) available = fill.at
      pnl += BigInt(fill.realizedMicros) - BigInt(fill.feeMicros)
      units += BigInt(fill.quantityAtoms) * BigInt(fill.priceAtoms)
    }
    if (bucket !== undefined) {
      bucket.count++
      bucket.pnl += pnl
      bucket.units += units
    }
    total += units
    gross += pnl
    prior.set(symbol, { side, pnl, available })
    rows.push({
      id,
      symbol,
      decision,
      available,
      group: bucket?.group ?? null,
      pnl: pnl.toString(),
      units: units.toString(),
    })
  }
  if (seen.size !== fills.length || !fills.every((f) => seen.has(f.id))) return null
  return {
    date,
    accountHash: sha256(account),
    open: calendar.openAt,
    nextOpen: clocks.nextOpen,
    policy: reentryPolicy.hash,
    episodes: rows.length,
    delayed,
    evidenceHash: digest(rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))),
    netMicros: (gross - BigInt(session.postedFeeDebitMicros)).toString(),
    units: total.toString(),
    buckets: buckets.map(({ group, count, pnl, units }) => ({
      group,
      count,
      pnlMicros: pnl.toString(),
      units: units.toString(),
    })),
  }
}

export type ReentryDay = NonNullable<ReturnType<typeof measureReentries>>

// A single bad session cannot switch on a veto. The turnover screen uses prior
// observations only. A subsequent breach is recorded, never erased by reselection.
export const chooseReentry = (days: readonly ReentryDay[]) => {
  const total = sum(days.map((d) => BigInt(d.units)))
  let skip: Group | null = null
  let best = 0n
  for (const [i, group] of groups.entries()) {
    const samples = days.map((d) => d.buckets[i]!)
    const loss = samples.map((s) => -BigInt(s.pnlMicros))
    const robust = sum(loss) - loss.reduce((a, b) => (a > b ? a : b), 0n)
    if (robust > best && retained(total, sum(samples.map((s) => BigInt(s.units))))) {
      best = robust
      skip = group
    }
  }
  return skip
}

const compare = (day: ReentryDay, skip: Group | null) => {
  const removed = day.buckets.find((b) => b.group === skip)
  const turnover = BigInt(day.units)
  const avoided = BigInt(removed?.units ?? '0')
  const net = BigInt(day.netMicros)
  const delta = -BigInt(removed?.pnlMicros ?? '0')
  return {
    skipped: removed?.count ?? 0,
    controlMicros: day.netMicros,
    shadowMicros: (net + delta).toString(),
    deltaMicros: delta.toString(),
    stressedControlMicros: (net - stress(turnover)).toString(),
    stressedShadowMicros: (net + delta - stress(turnover - avoided)).toString(),
    controlTurnoverMicros: (turnover / perMicro).toString(),
    shadowTurnoverMicros: ((turnover - avoided) / perMicro).toString(),
    turnoverPreserved: retained(turnover, avoided),
  }
}

type Comparison = ReturnType<typeof compare>
interface Observation {
  day: ReentryDay
  paired: Comparison | null
}
export interface ReentryTrack {
  observations: Observation[]
  plan: {
    forOpen: string
    frozenAt: string
    sourceRevision: string
    historyHash: string
    skip: Group | null
  }
}
const rolling = (observations: Observation[]) => {
  const pairs = observations.flatMap((o) => (o.paired !== null ? [o.paired] : []))
  const add = (key: Exclude<keyof Comparison, 'skipped' | 'turnoverPreserved'>) => sum(pairs.map((p) => BigInt(p[key])))
  const delta = add('deltaMicros')
  const best = pairs.reduce((a, b) => (BigInt(b.deltaMicros) > a ? BigInt(b.deltaMicros) : a), 0n)
  const base = add('controlTurnoverMicros'),
    shadow = add('shadowTurnoverMicros')
  return {
    pairedSessions: pairs.length,
    changedSessions: pairs.filter((p) => p.skipped > 0).length,
    controlMicros: add('controlMicros').toString(),
    shadowMicros: add('shadowMicros').toString(),
    deltaMicros: delta.toString(),
    deltaExBestDayMicros: (delta - best).toString(),
    stressedControlMicros: add('stressedControlMicros').toString(),
    stressedShadowMicros: add('stressedShadowMicros').toString(),
    retainedBps: base === 0n ? null : Number((shadow * 10000n) / base),
  }
}

export const learnReentries = (
  previous: ReentryTrack | null,
  day: ReentryDay,
  frozenAt: string,
  sourceRevision: string,
) => {
  if (
    day.policy !== reentryPolicy.hash ||
    day.open.slice(0, 10) !== day.date ||
    !before(day.open, frozenAt) ||
    !before(frozenAt, day.nextOpen)
  )
    return null
  const { observations = [], plan } = previous ?? {}
  const history = observations.map((o) => o.day)
  const last = history.at(-1)
  if (
    previous !== null &&
    (plan === undefined ||
      last === undefined ||
      last.nextOpen !== plan.forOpen ||
      last.accountHash !== day.accountHash ||
      before(day.open, plan.forOpen) ||
      !before(last.open, plan.frozenAt) ||
      !before(plan.frozenAt, plan.forOpen) ||
      history.some((d) => d.policy !== day.policy) ||
      plan.historyHash !== digest(observations) ||
      plan.skip !== chooseReentry(history))
  )
    return null
  // A missed open breaks the sequence. Preserve the earlier per-date receipts
  // and start unpaired, with no transfer of weights or performance across the gap.
  const missedOpen = plan !== undefined && plan.forOpen !== day.open ? plan.forOpen : null
  const applied = missedOpen === null ? (plan ?? null) : null
  const paired = applied !== null ? compare(day, applied.skip) : null
  const updated = [...(missedOpen === null ? observations : []), { day, paired }].slice(-rule.historySessions)
  const next = {
    forOpen: day.nextOpen,
    frozenAt,
    sourceRevision,
    historyHash: digest(updated),
    skip: chooseReentry(updated.map((o) => o.day)),
  }
  return {
    track: { observations: updated, plan: next },
    report: {
      mode: 'shadow' as const,
      policy: reentryPolicy,
      session: day.date,
      evidenceHash: day.evidenceHash,
      episodes: day.episodes,
      delayed: day.delayed,
      missedOpen,
      applied,
      paired,
      rolling: rolling(updated),
      next,
    },
  }
}
