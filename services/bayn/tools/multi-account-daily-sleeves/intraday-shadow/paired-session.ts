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

const scheduleGap = (journal: Journal, plan?: ChallengePlan): Gap | null => {
  const revision = plan?.revision ?? journal.cuts[0]?.revision
  if (plan !== undefined && (journal.openMs !== plan.openMs || plan.session !== journal.session)) return 'clock'
  let after = -1
  for (const cut of journal.cuts) {
    if (cut.revision !== revision) return 'revision'
    if (after >= journal.minutes - 2) return 'clock'
    const due = dueAfter(journal, after)
    if (
      cut.skipped !== 0 ||
      cut.late ||
      !Number.isSafeInteger(cut.at) ||
      cut.at < due ||
      cut.through !== cutAt(journal, due) ||
      cut.at > journal.openMs + (cut.through + 1) * minuteMs + 30_000
    )
      return 'clock'
    if (cut.bars.empty) return 'bars'
    after = cut.through
  }
  return after === journal.minutes - 2 ? null : 'clock'
}

const sleeveGap = (journal: Journal, sleeve: Sleeve): Gap | null => {
  if (journal.cuts.some((c) => c.gaps[sleeve] !== undefined)) return 'bars'
  const expected = journal.cuts.flatMap((c) =>
    c.admissions.filter((s) => s.sleeve === sleeve).map((signal) => ({ at: c.at, signal })),
  )
  const actual = journal.tickets.filter((t) => t.sleeve === sleeve && t.admitted)
  if (
    actual.length !== expected.length ||
    expected.some(({ at, signal }, i) => {
      const t = actual[i]!
      return (
        t.decidedAt !== at ||
        t.slot !== signal.slot ||
        t.symbol !== signal.symbol ||
        t.minute !== signal.minute ||
        t.exitBy !== signal.exitBy ||
        t.units !== signal.units ||
        t.intent !== signal.intent ||
        t.qqqShares !== signal.qqqShares
      )
    })
  )
    return 'execution'
  if (!actual.every((t) => closedAsRecorded(journal, t))) return 'execution'
  return null
}

export const summarize = (journal: Journal) => {
  const missedCuts = journal.cuts.reduce((sum, c) => sum + c.skipped, 0)
  const lateCuts = journal.cuts.filter((c) => c.late).length
  const missingBars = journal.cuts.reduce((sum, c) => sum + c.bars.missing, 0)
  const expectedBars = journal.cuts.reduce((sum, c) => sum + c.bars.expected, 0)
  const emptyCuts = journal.cuts.filter((c) => c.bars.empty).length
  const gap = scheduleGap(journal)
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
  const gap = scheduleGap(journal, plan)
  const byTime = new Map(cuts.map((c) => [c.at, c]))
  const marks: ChallengeFrame['marks'] = {}
  const evidence: Record<string, Evidence> = {}
  for (const { sleeve, id, spreadBps } of challenge.members) {
    const tickets: Journal['tickets'] = []
    const excluded: number[] = []
    let reason = gap ?? sleeveGap(journal, sleeve)
    for (const t of journal.tickets) {
      if (t.sleeve !== sleeve || !t.admitted) continue
      const cut = byTime.get(t.decidedAt)
      if (cut === undefined || cut.through !== t.minute) {
        reason ??= 'clock'
        continue
      }
      if (spreadBps !== null) {
        const screen = cut.screen
        const checked = screenEntries([t], cut.at, screen?.quotes ?? null)
        if (
          screen == null ||
          checked === null ||
          checked.unavailable.length > 0 ||
          screen.slots.includes(t.slot) !== checked.slots.includes(t.slot)
        ) {
          reason ??= 'indication'
          continue
        }
        if (!checked.slots.includes(t.slot)) {
          excluded.push(t.slot)
          continue
        }
      }
      tickets.push(t)
    }
    const slots = tickets.map((t) => t.slot)
    const decisionHash = digest([inputHash, id, slots, excluded])
    let mark: Mark | null = null
    if (reason === null) {
      const pair = comparePrices({ ...journal, tickets }, prices)
      const iexBps = pair.iex.find((s) => s.sleeve === sleeve)!.stress5Bps
      const sipBps = pair.sip.find((s) => s.sleeve === sleeve)!.stress5Bps
      if (pair.matched !== tickets.length || iexBps === null || sipBps === null) reason = 'audit'
      else mark = { trades: pair.matched, iexBps, sipBps }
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
