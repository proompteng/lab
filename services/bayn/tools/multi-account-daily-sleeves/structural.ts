import { Result } from 'effect'

import { OrderSide } from '@/src/execution/contracts'
import { canonicalHashV1Result, sha256 } from '@/src/hash'
import { quantityScale } from '@/src/quantity'
import { roundDiv } from '@/src/strategy/execution-model/fixed-point'
import { before, type AuditSession } from '@/tools/reports/live-profitability/evidence'
import type { ClosedEpisode } from '@/tools/reports/live-profitability/live-profitability-audit-core'
import { jevPrograms } from '@/tools/reports/scorecard/jev-cohort'

const bpsScale = 10_000n
const perMicro = quantityScale * 1_000n

const rule = {
  version: 'bayn.jev.structural-stop.v1',
  sleeve: jevPrograms.JEV_V50.cohort,
  strategyProtocol: jevPrograms.JEV_V50.strategyProtocol,
  minimumPlanStopBps: 50,
  riskBudgetBps: 36,
  maximumSymbolWeightBps: 4_000,
  maximumOrderNotionalMicros: '40000000000',
  historySessions: 20,
  gap: 'archive-and-restart-unpaired',
  cost: 'retain-posted-fees-plus-1bp-and-2bp-each-side',
} as const

const digest = (value: unknown) => Result.getOrThrow(canonicalHashV1Result(value))
export const structuralPolicy = { ...rule, hash: digest(rule) }

export interface StructuralBracket {
  readonly entryLimitMicros: string
  readonly stopMicros: string
}

interface Clocks {
  readonly strategyProtocol: string | null
  readonly available: ReadonlyMap<string, string | null>
  readonly decisions: ReadonlyMap<string, string>
  readonly brackets?: ReadonlyMap<string, StructuralBracket>
  readonly nextOpen: string | null
}

const sum = (xs: readonly bigint[]) => xs.reduce((a, b) => a + b, 0n)
const round = (value: bigint, divisor: bigint) => Result.getOrThrow(roundDiv(value, divisor))
const stress = (turnoverMicros: bigint, bpsPerSide: bigint) => (turnoverMicros * bpsPerSide + bpsScale - 1n) / bpsScale

const computeTargetShares = (input: {
  readonly openingEquityMicros: bigint
  readonly entryLimitMicros: bigint
  readonly stopDistanceMicros: bigint
}): bigint => {
  const { openingEquityMicros, entryLimitMicros, stopDistanceMicros } = input
  if (openingEquityMicros <= 0n || entryLimitMicros <= 0n || stopDistanceMicros <= 0n) return 0n
  const riskBudgetMicros = (openingEquityMicros * BigInt(rule.riskBudgetBps)) / bpsScale
  const maxWeightNotionalMicros = (openingEquityMicros * BigInt(rule.maximumSymbolWeightBps)) / bpsScale
  const maxNotionalMicros = BigInt(rule.maximumOrderNotionalMicros)
  const capNotionalMicros = maxWeightNotionalMicros < maxNotionalMicros ? maxWeightNotionalMicros : maxNotionalMicros
  const byRisk = riskBudgetMicros / stopDistanceMicros
  const byNotional = capNotionalMicros / entryLimitMicros
  return byRisk < byNotional ? byRisk : byNotional
}

export const measureStructural = (
  account: string,
  session: AuditSession,
  episodes: readonly ClosedEpisode[],
  clocks?: Clocks,
) => {
  const { calendar, date, fills, openingEquityMicros } = session
  if (
    calendar === null ||
    openingEquityMicros === null ||
    clocks === undefined ||
    clocks.brackets === undefined ||
    clocks.nextOpen === null ||
    clocks.nextOpen.slice(0, 10) <= date
  )
    return null
  const openingEquity = BigInt(openingEquityMicros)
  if (
    openingEquity <= 0n ||
    clocks.strategyProtocol !== rule.strategyProtocol ||
    session.entries.some((e) => e.sleeve !== rule.sleeve) ||
    session.openingPositions.some((p) => p.quantityAtoms !== '0')
  )
    return null

  const closed = new Set<string>()
  const seen = new Set<string>()
  const rows = []
  let controlGross = 0n
  let controlTurnoverMicros = 0n
  let filteredGross = 0n
  let filteredTurnoverMicros = 0n
  let sizedGross = 0n
  let sizedTurnoverMicros = 0n
  let retainedCount = 0

  for (const { entry, entered, exited } of episodes) {
    const { id, symbol, side } = entry
    const decision = clocks.decisions.get(id)
    const bracket = clocks.brackets.get(id)
    const first = entered[0]
    if (
      entry.sleeve !== rule.sleeve ||
      closed.has(id) ||
      bracket === undefined ||
      first === undefined ||
      exited.length === 0 ||
      decision === undefined ||
      before(decision, calendar.openAt) ||
      !before(decision, first.at)
    )
      return null
    closed.add(id)

    const entryLimitMicros = BigInt(bracket.entryLimitMicros)
    const stopMicros = BigInt(bracket.stopMicros)
    const stopDistanceMicros = side === OrderSide.Buy ? entryLimitMicros - stopMicros : stopMicros - entryLimitMicros
    if (entryLimitMicros <= 0n || stopMicros <= 0n || stopDistanceMicros <= 0n) return null

    let episodePnl = 0n
    let episodeFees = 0n
    let enteredAtoms = 0n
    let exitedAtoms = 0n
    let entryUnits = 0n
    let exitUnits = 0n
    for (const fill of entered) {
      const recorded = clocks.available.get(fill.id)
      if (recorded == null || seen.has(fill.id) || fill.realizedMicros === null || !before(fill.at, calendar.closeAt))
        return null
      seen.add(fill.id)
      const qty = BigInt(fill.quantityAtoms)
      const px = BigInt(fill.priceAtoms)
      const fee = BigInt(fill.feeMicros)
      enteredAtoms += qty
      entryUnits += qty * px
      episodeFees += fee
      episodePnl += BigInt(fill.realizedMicros) - fee
    }
    for (const fill of exited) {
      const recorded = clocks.available.get(fill.id)
      if (recorded == null || seen.has(fill.id) || fill.realizedMicros === null || !before(fill.at, calendar.closeAt))
        return null
      seen.add(fill.id)
      const qty = BigInt(fill.quantityAtoms)
      const px = BigInt(fill.priceAtoms)
      const fee = BigInt(fill.feeMicros)
      exitedAtoms += qty
      exitUnits += qty * px
      episodeFees += fee
      episodePnl += BigInt(fill.realizedMicros) - fee
    }
    if (enteredAtoms <= 0n || enteredAtoms !== exitedAtoms || enteredAtoms % quantityScale !== 0n) return null

    const actualShares = enteredAtoms / quantityScale
    const entryNotionalMicros = round(entryUnits, perMicro)
    const exitNotionalMicros = round(exitUnits, perMicro)
    const episodeTurnoverMicros = entryNotionalMicros + exitNotionalMicros
    const admitted = stopDistanceMicros * bpsScale >= entryLimitMicros * BigInt(rule.minimumPlanStopBps)
    const plannedStopBpsFloor = (stopDistanceMicros * bpsScale) / entryLimitMicros

    let sizedEpisodePnl = 0n
    let sizedEpisodeTurnoverMicros = 0n
    let targetShares = 0n
    if (admitted) {
      retainedCount++
      filteredGross += episodePnl
      filteredTurnoverMicros += episodeTurnoverMicros
      targetShares = computeTargetShares({ openingEquityMicros: openingEquity, entryLimitMicros, stopDistanceMicros })
      if (targetShares > 0n) {
        const scaledEntryNotional = round(entryNotionalMicros * targetShares, actualShares)
        const scaledExitNotional = round(exitNotionalMicros * targetShares, actualShares)
        const scaledFees = round(episodeFees * targetShares, actualShares)
        const direction = side === OrderSide.Buy ? 1n : -1n
        sizedEpisodePnl = direction * (scaledExitNotional - scaledEntryNotional) - scaledFees
        sizedEpisodeTurnoverMicros = scaledEntryNotional + scaledExitNotional
        sizedGross += sizedEpisodePnl
        sizedTurnoverMicros += sizedEpisodeTurnoverMicros
      }
    }

    controlGross += episodePnl
    controlTurnoverMicros += episodeTurnoverMicros
    rows.push({
      id,
      symbol,
      side,
      decision,
      admitted,
      plannedStopBpsFloor: plannedStopBpsFloor.toString(),
      actualShares: actualShares.toString(),
      targetShares: targetShares.toString(),
      controlPnlMicros: episodePnl.toString(),
      sizedPnlMicros: sizedEpisodePnl.toString(),
      controlTurnoverMicros: episodeTurnoverMicros.toString(),
      sizedTurnoverMicros: sizedEpisodeTurnoverMicros.toString(),
    })
  }
  if (seen.size !== fills.length || !fills.every((f) => seen.has(f.id))) return null

  const postedFees = BigInt(session.postedFeeDebitMicros)
  return {
    date,
    accountHash: sha256(account),
    open: calendar.openAt,
    nextOpen: clocks.nextOpen,
    policy: structuralPolicy.hash,
    openingEquityMicros,
    episodes: rows.length,
    retainedEpisodes: retainedCount,
    skippedEpisodes: rows.length - retainedCount,
    evidenceHash: digest(rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))),
    controlNetMicros: (controlGross - postedFees).toString(),
    filteredNetMicros: (filteredGross - postedFees).toString(),
    sizedNetMicros: (sizedGross - postedFees).toString(),
    controlTurnoverMicros: controlTurnoverMicros.toString(),
    filteredTurnoverMicros: filteredTurnoverMicros.toString(),
    sizedTurnoverMicros: sizedTurnoverMicros.toString(),
  }
}

export type StructuralDay = NonNullable<ReturnType<typeof measureStructural>>

const compare = (day: StructuralDay) => {
  const control = BigInt(day.controlNetMicros)
  const filtered = BigInt(day.filteredNetMicros)
  const sized = BigInt(day.sizedNetMicros)
  const controlTurn = BigInt(day.controlTurnoverMicros)
  const filteredTurn = BigInt(day.filteredTurnoverMicros)
  const sizedTurn = BigInt(day.sizedTurnoverMicros)
  return {
    retained: day.retainedEpisodes,
    skipped: day.skippedEpisodes,
    controlMicros: control.toString(),
    filteredMicros: filtered.toString(),
    sizedMicros: sized.toString(),
    filteredDeltaMicros: (filtered - control).toString(),
    sizedDeltaMicros: (sized - control).toString(),
    stressed1ControlMicros: (control - stress(controlTurn, 1n)).toString(),
    stressed1FilteredMicros: (filtered - stress(filteredTurn, 1n)).toString(),
    stressed1SizedMicros: (sized - stress(sizedTurn, 1n)).toString(),
    stressed2ControlMicros: (control - stress(controlTurn, 2n)).toString(),
    stressed2SizedMicros: (sized - stress(sizedTurn, 2n)).toString(),
    controlTurnoverMicros: controlTurn.toString(),
    filteredTurnoverMicros: filteredTurn.toString(),
    sizedTurnoverMicros: sizedTurn.toString(),
  }
}

type Comparison = ReturnType<typeof compare>
interface Observation {
  readonly day: StructuralDay
  readonly paired: Comparison | null
}

export interface StructuralTrack {
  readonly observations: Observation[]
  readonly plan: {
    readonly forOpen: string
    readonly frozenAt: string
    readonly sourceRevision: string
    readonly historyHash: string
  }
}

const rolling = (observations: readonly Observation[]) => {
  const pairs = observations.flatMap((o) => (o.paired !== null ? [o.paired] : []))
  const add = (key: Exclude<keyof Comparison, 'retained' | 'skipped'>) => sum(pairs.map((p) => BigInt(p[key])))
  const sizedDelta = add('sizedDeltaMicros')
  const bestSizedDelta = pairs.reduce((a, b) => (BigInt(b.sizedDeltaMicros) > a ? BigInt(b.sizedDeltaMicros) : a), 0n)
  const stressed1Sized = add('stressed1SizedMicros')
  const bestStressed1Sized = pairs.reduce(
    (a, b) => (BigInt(b.stressed1SizedMicros) > a ? BigInt(b.stressed1SizedMicros) : a),
    0n,
  )
  return {
    pairedSessions: pairs.length,
    changedSessions: pairs.filter((p) => p.skipped > 0 || p.sizedMicros !== p.controlMicros).length,
    controlMicros: add('controlMicros').toString(),
    filteredMicros: add('filteredMicros').toString(),
    sizedMicros: add('sizedMicros').toString(),
    filteredDeltaMicros: add('filteredDeltaMicros').toString(),
    sizedDeltaMicros: sizedDelta.toString(),
    sizedDeltaExBestDayMicros: (sizedDelta - bestSizedDelta).toString(),
    stressed1ControlMicros: add('stressed1ControlMicros').toString(),
    stressed1FilteredMicros: add('stressed1FilteredMicros').toString(),
    stressed1SizedMicros: stressed1Sized.toString(),
    stressed1SizedExBestDayMicros: (stressed1Sized - bestStressed1Sized).toString(),
    stressed2ControlMicros: add('stressed2ControlMicros').toString(),
    stressed2SizedMicros: add('stressed2SizedMicros').toString(),
    controlTurnoverMicros: add('controlTurnoverMicros').toString(),
    filteredTurnoverMicros: add('filteredTurnoverMicros').toString(),
    sizedTurnoverMicros: add('sizedTurnoverMicros').toString(),
  }
}

export const learnStructural = (
  previous: StructuralTrack | null,
  day: StructuralDay,
  frozenAt: string,
  sourceRevision: string,
) => {
  if (
    day.policy !== structuralPolicy.hash ||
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
      plan.historyHash !== digest(observations))
  )
    return null

  const missedOpen = plan !== undefined && plan.forOpen !== day.open ? plan.forOpen : null
  const applied = missedOpen === null ? (plan ?? null) : null
  const paired = applied !== null ? compare(day) : null
  const updated = [...(missedOpen === null ? observations : []), { day, paired }].slice(-rule.historySessions)
  const next = {
    forOpen: day.nextOpen,
    frozenAt,
    sourceRevision,
    historyHash: digest(updated),
  }
  return {
    track: { observations: updated, plan: next },
    report: {
      mode: 'shadow' as const,
      policy: structuralPolicy,
      session: day.date,
      evidenceHash: day.evidenceHash,
      episodes: day.episodes,
      retainedEpisodes: day.retainedEpisodes,
      skippedEpisodes: day.skippedEpisodes,
      missedOpen,
      applied,
      paired,
      rolling: rolling(updated),
      next,
    },
  }
}
