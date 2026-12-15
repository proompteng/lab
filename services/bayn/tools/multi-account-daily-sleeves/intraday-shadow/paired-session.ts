import { comparePrices, score, type AuditPrices, type Journal } from './book'
import { challenge, type ChallengeFrame } from './challenge'

export const summarize = (journal: Journal) => {
  const missedCuts = journal.cuts.reduce((sum, c) => sum + c.skipped, 0)
  const lateCuts = journal.cuts.filter((c) => c.late).length
  const missingBars = journal.cuts.reduce((sum, c) => sum + c.bars.missing, 0)
  const expectedBars = journal.cuts.reduce((sum, c) => sum + c.bars.expected, 0)
  const emptyCuts = journal.cuts.filter((c) => c.bars.empty).length
  const scores = score(journal)
  return {
    scores,
    missedCuts,
    lateCuts,
    missingBars,
    expectedBars,
    emptyCuts,
    complete:
      journal.cuts.at(-1)?.through === journal.minutes - 2 &&
      missedCuts === 0 &&
      lateCuts === 0 &&
      emptyCuts === 0 &&
      scores.every((s) => s.open === 0) &&
      journal.tickets.every((t) => !t.admitted || t.entry !== null),
  }
}

// Keep the original admission sequence, including unfilled slots. Filtering can remove
// a ticket, never substitute a later signal, consolidated entry or more attractive exit.
export const measureChallenge = (journal: Journal, prices: AuditPrices): ChallengeFrame => {
  const marks: ChallengeFrame['marks'] = {}
  const { complete } = summarize(journal)
  const screens = new Map(journal.cuts.map((c) => [c.at, c.screen]))
  for (const { sleeve, id, spreadBps } of challenge.members) {
    marks[id] = null
    if (!complete) continue
    const control = journal.tickets.filter((t) => t.sleeve === sleeve && t.entry !== null)
    if (spreadBps !== null && control.some((t) => screens.get(t.decidedAt) == null)) continue
    const tickets =
      spreadBps === null ? control : control.filter((t) => screens.get(t.decidedAt)!.slots.includes(t.slot))
    const pair = comparePrices({ ...journal, tickets }, prices)
    if (pair.matched !== tickets.length) continue
    const iexBps = pair.iex.find((s) => s.sleeve === sleeve)!.stress5Bps
    const sipBps = pair.sip.find((s) => s.sleeve === sleeve)!.stress5Bps
    if (iexBps !== null && sipBps !== null) marks[id] = { trades: pair.matched, iexBps, sipBps }
  }
  return { session: journal.session, marks }
}
