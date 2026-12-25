import { sha256 } from '@/src/hash'
import {
  closedAsRecorded,
  comparePrices,
  score,
  screenEntries,
  shadowSleeves,
  type AuditPrices,
  type Journal,
  type Sleeve,
} from './book'
import { challenge, type ChallengeFrame, type ChallengePlan } from './challenge'
import { cutAt, dueAfter, minuteMs } from './data'

type Gap = 'clock' | 'revision' | 'bars' | 'execution' | 'indication' | 'audit'
type Mark = NonNullable<ChallengeFrame['marks'][string]>
interface Evidence {
  control: Sleeve
  inputHash: string
  decisionHash: string
  slots: number[]
  excluded: number[]
  reason: Gap | null
  delta: Omit<Mark, 'trades'> | null
}

type Ticket = Journal['tickets'][number]
type Recorded = Journal['cuts'][number]
type Signal = Recorded['admissions'][number]
type Binding = Pick<ChallengePlan, 'session' | 'openMs' | 'revision'>

const matches = (t: Ticket, at: number, s: Signal) =>
  t.admitted &&
  s.admitted &&
  t.decidedAt === at &&
  t.slot === s.slot &&
  t.sleeve === s.sleeve &&
  t.symbol === s.symbol &&
  t.minute === s.minute &&
  t.exitBy === s.exitBy &&
  t.units === s.units &&
  t.intent === s.intent &&
  t.qqqShares === s.qqqShares

const indication = (cut: Recorded, s: Signal) => {
  const screen = cut.screen
  if (screen == null) return null
  const checked = screenEntries([s], cut.at, screen.quotes)
  if (checked === null || checked.unavailable.length > 0 || screen.unavailable.includes(s.slot)) return null
  const keep = checked.slots.includes(s.slot)
  return screen.slots.filter((slot) => slot === s.slot).length === Number(keep) ? (keep ? 'keep' : 'skip') : null
}

const priced = (journal: Journal, tickets: Ticket[], sleeve: Sleeve, prices: AuditPrices): Mark | null => {
  const pair = comparePrices({ ...journal, tickets }, prices)
  const iexBps = pair.iex.find((s) => s.sleeve === sleeve)!.stress5Bps
  const sipBps = pair.sip.find((s) => s.sleeve === sleeve)!.stress5Bps
  if (pair.matched !== tickets.length || iexBps === null || sipBps === null) return null
  return { trades: pair.matched, iexBps, sipBps }
}

const scheduleFailure = (journal: Journal, plan?: Binding, complete = true) => {
  const fail = (index: number, reason: Gap) => ({ index, reason })
  const revision = plan?.revision ?? journal.cuts[0]?.revision
  if (plan !== undefined && (journal.openMs !== plan.openMs || plan.session !== journal.session))
    return fail(0, 'clock')
  let after = -1
  for (const [index, cut] of journal.cuts.entries()) {
    if (cut.revision !== revision) return fail(index, 'revision')
    if (after >= journal.minutes - 2) return fail(index, 'clock')
    const due = dueAfter(journal, after)
    if (
      cut.skipped !== 0 ||
      cut.late ||
      !Number.isSafeInteger(cut.at) ||
      cut.at < due ||
      cut.through !== cutAt(journal, due) ||
      cut.at > journal.openMs + (cut.through + 1) * minuteMs + 30_000
    )
      return fail(index, 'clock')
    if (cut.bars.empty) return fail(index, 'bars')
    after = cut.through
  }
  return !complete || after === journal.minutes - 2 ? null : fail(journal.cuts.length, 'clock')
}

const sleeveGap = (journal: Journal, sleeve: Sleeve, excluded: readonly number[] = []): Gap | null => {
  const actual = journal.tickets.filter((t) => t.sleeve === sleeve && t.admitted)
  for (const cut of journal.cuts) {
    const gaps = cut.gaps[sleeve]
    if (gaps === undefined) continue
    // Only W9 holding marks after the entry window can be irrelevant to a pre-cut exclusion.
    const skippedHold = (symbol: string) => {
      const open = actual.filter(
        (t) =>
          t.symbol === symbol &&
          t.entry !== null &&
          t.minute < cut.through &&
          cut.through + 1 < t.exitBy &&
          (t.exit === null || cut.at <= (t.exitAttempts.at(-1)?.at ?? -1)),
      )
      return open.length > 0 && open.every((t) => excluded.includes(t.slot))
    }
    if (sleeve !== 'W9-1' || cut.through <= 10 || gaps.length === 0 || !gaps.every(skippedHold)) return 'bars'
  }
  const expected = journal.cuts.flatMap((c) =>
    c.admissions.filter((s) => s.sleeve === sleeve).map((signal) => ({ at: c.at, signal })),
  )
  if (
    new Set(actual.map((t) => t.slot)).size !== actual.length ||
    actual.length !== expected.length ||
    expected.some(({ at, signal }, i) => !matches(actual[i]!, at, signal))
  )
    return 'execution'
  if (!actual.every((t) => excluded.includes(t.slot) || closedAsRecorded(journal, t))) return 'execution'
  return null
}

export const summarize = (journal: Journal) => {
  const missedCuts = journal.cuts.reduce((sum, c) => sum + c.skipped, 0)
  const lateCuts = journal.cuts.filter((c) => c.late).length
  const missingBars = journal.cuts.reduce((sum, c) => sum + c.bars.missing, 0)
  const expectedBars = journal.cuts.reduce((sum, c) => sum + c.bars.expected, 0)
  const emptyCuts = journal.cuts.filter((c) => c.bars.empty).length
  const gap = scheduleFailure(journal)?.reason ?? null
  const coverage = shadowSleeves.map((sleeve) => ({
    sleeve,
    reason: gap ?? sleeveGap(journal, sleeve),
    affectedCuts: journal.cuts.filter((c) => c.gaps[sleeve] !== undefined).length,
  }))
  return {
    scores: score(journal),
    missedCuts,
    lateCuts,
    missingBars,
    expectedBars,
    emptyCuts,
    coverage,
    complete: coverage.every((s) => s.reason === null),
  }
}

const digest = (x: unknown) => sha256(JSON.stringify(x))

// Membership is determined by the frozen indication. Repricing can only measure
// the selected slots. It never admits a replacement or supplies a missing screen.
export const measureChallenge = (journal: Journal, prices: AuditPrices, plan?: ChallengePlan) => {
  const { session, openMs, historyHash, cuts } = journal
  const inputHash = digest([challenge.protocol, session, openMs, historyHash, cuts])
  const gap = scheduleFailure(journal, plan)?.reason ?? null
  const byTime = new Map(cuts.map((c) => [c.at, c]))
  const marks: ChallengeFrame['marks'] = {}
  const evidence: Record<string, Evidence> = {}
  for (const { sleeve, id, spreadBps } of challenge.members) {
    const tickets: Journal['tickets'] = []
    const excluded: number[] = []
    let reason: Gap | null = gap
    for (const t of journal.tickets) {
      if (t.sleeve !== sleeve || !t.admitted) continue
      const cut = byTime.get(t.decidedAt)
      if (cut === undefined || cut.through !== t.minute) {
        reason ??= 'clock'
        continue
      }
      if (spreadBps !== null) {
        const action = indication(cut, t)
        if (action === null) {
          reason ??= 'indication'
          continue
        }
        if (action === 'skip') {
          excluded.push(t.slot)
          continue
        }
      }
      tickets.push(t)
    }
    reason ??= sleeveGap(journal, sleeve, excluded)
    const slots = tickets.map((t) => t.slot)
    const decisionHash = digest([inputHash, id, slots, excluded])
    let mark: Mark | null = null
    if (reason === null) {
      mark = priced(journal, tickets, sleeve, prices)
      if (mark === null) reason = 'audit'
    }
    marks[id] = mark
    evidence[id] = { control: sleeve, inputHash, decisionHash, slots, excluded, reason, delta: null }
  }
  for (const [id, item] of Object.entries(evidence)) {
    const reference = marks[item.control],
      mark = marks[id]
    if (mark != null && reference != null)
      item.delta = { iexBps: mark.iexBps - reference.iexBps, sipBps: mark.sipBps - reference.sipBps }
  }
  return { session, marks, evidence }
}

// A read-only projection of the common admissions. Never mix partial evidence
// into the daily marks, allocation or qualification history.
export const reviewAdmissions = (journal: Journal, plan: Binding, prices: AuditPrices | null) => {
  const failure = scheduleFailure(journal, plan, prices !== null)
  const admissions = journal.cuts.flatMap((cut, index) => cut.admissions.map((signal) => ({ cut, index, signal })))
  return admissions.map(({ cut, index, signal }) => {
    const { slot, sleeve, symbol } = signal
    const challenger = challenge.members.find((m) => m.sleeve === sleeve && m.spreadBps !== null)!.id
    const at = cut.at
    const inputHash = digest([
      challenge.protocol,
      journal.session,
      journal.historyHash,
      cut.revision,
      cut.inputHash,
      at,
      signal,
      cut.screen,
    ])
    // A later interruption blocks pricing, but cannot rewrite a frozen decision.
    const entryGap =
      failure !== null && failure.index <= index ? failure.reason : cut.gaps[sleeve] !== undefined ? 'bars' : null
    const action = entryGap === null ? indication(cut, signal) : null
    const decisionHash = digest([inputHash, challenger, action])
    const receipt = { control: sleeve, challenger, slot, symbol, at, inputHash, decisionHash, action }
    const unavailable = (reason: Gap | 'pending') => ({ ...receipt, reason, comparison: null })
    if (entryGap !== null) return unavailable(entryGap)
    if (action === null) return unavailable('indication')
    if (failure !== null) return unavailable(failure.reason)
    const tickets = journal.tickets.filter((t) => t.slot === slot)
    const t = tickets[0]
    if (
      t === undefined ||
      tickets.length !== 1 ||
      cut.through !== signal.minute ||
      !matches(t, at, signal) ||
      admissions.filter((a) => a.signal.slot === slot).length !== 1 ||
      t.miss !== null ||
      t.entry === null
    )
      return unavailable('execution')
    if (prices === null) return unavailable('pending')
    if (!closedAsRecorded(journal, t)) return unavailable('execution')
    const exitAt = t.exitAttempts.at(-1)!.at
    if (journal.cuts.some((c) => c.at > at && c.at <= exitAt && c.gaps[sleeve] !== undefined))
      return unavailable('bars')
    const control = priced(journal, [t], sleeve, prices)
    if (control === null) return unavailable('audit')
    const variant = action === 'keep' ? control : { trades: 0, iexBps: 0, sipBps: 0 }
    const delta = { iexBps: variant.iexBps - control.iexBps, sipBps: variant.sipBps - control.sipBps }
    return { ...receipt, reason: null, comparison: { exitAt, control, variant, delta } }
  })
}
