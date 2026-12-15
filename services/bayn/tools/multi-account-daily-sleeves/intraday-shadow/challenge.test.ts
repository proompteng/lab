import { expect, test } from 'bun:test'
import { challenge, openChallenge, closeChallenge, type ChallengeFrame, type Track } from './challenge'

const date = (i: number) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10)
const open = (track: Track | null, day = track?.days.length ?? 0) =>
  openChallenge(track, { session: date(day), previous: date(day - 1), openMs: 100, now: 90, revision: 'a'.repeat(40) })
const paired = (iexBps: number, sipBps = iexBps) => ({ trades: 1, iexBps, sipBps })
const frame = (i: number, patch: Partial<ChallengeFrame['marks']> = {}): ChallengeFrame => ({
  session: date(i),
  previous: date(i - 1),
  marks: {
    ...Object.fromEntries(challenge.members.map(({ id }) => [id, { trades: 0, iexBps: 0, sipBps: 0 }])),
    ...patch,
  } as ChallengeFrame['marks'],
})
const [first, tighter, other] = challenge.members.map((m) => m.id) as [string, string, string]
const lead = (days: number) => ({
  protocol: challenge.protocol,
  days: Array.from({ length: days }, (_, i) =>
    frame(i, {
      [first]: paired(400),
      [tighter]: paired(320),
      [other]: paired(400, -10),
    }),
  ),
})

test('starts from cash with all six hypotheses frozen before any prices and no broker authority', () => {
  const initial = open(null)
  expect(initial).toMatchObject({ blocked: null, sessions: 0, cashMicros: 1_000_000, weights: {} })
  expect(initial.members).toHaveLength(6)
  const early = openChallenge(null, { ...initial, now: initial.openMs - challenge.preOpenMs - 1 })
  expect(early.blocked).toBe('early')
  expect(
    openChallenge(null, { session: date(0), previous: date(-1), openMs: 100, now: 100, revision: 'a'.repeat(40) })
      .blocked,
  ).toBe('late')
  const day = frame(0, { [first]: paired(200) })
  const settled = closeChallenge(null, initial, day)
  expect(settled.close).toMatchObject({ iexBps: 0, sipBps: 0 })
  expect(settled.track?.days).toEqual([day])
  expect(open(settled.track).sessions).toBe(1)
  expect(initial.sessions).toBe(0)
  expect(JSON.parse(JSON.stringify(settled))).toEqual(settled)
})

test('tests the full family, selects only one variant per sleeve and books the precommitted weight on the next day', () => {
  expect(open(lead(19)).weights).toEqual({})
  const track = lead(28)
  const plan = open(track)
  expect(plan.members.map((m) => m.qualified)).toEqual([true, true, false, false, false, false])
  expect(plan.weights).toEqual({ [first]: 400_000 })
  expect(plan.cashMicros).toBe(600_000)
  const down = frame(28, { [first]: paired(-50, -40), [tighter]: paired(500) })
  const { close } = closeChallenge(track, plan, down)
  expect(close).toMatchObject({ iexBps: -20, sipBps: -16 })
  expect(plan.weights).toEqual({ [first]: 400_000 })
  const missing = closeChallenge(track, plan, frame(28, { [first]: null }))
  expect(missing.close).toMatchObject({ iexBps: null, sipBps: null })
  expect(open(missing.track).weights).toEqual({ [tighter]: 400_000 })
})

test('demotes deteriorating or dormant hypotheses even after the first selection, preserving the initial witness', () => {
  const initial = lead(36)
  const prior = open(initial)
  const reversal = open({
    ...initial,
    days: [...initial.days, ...Array.from({ length: 20 }, (_, i) => frame(36 + i, { [first]: paired(-350) }))],
  })
  expect(reversal.weights).toEqual({})
  expect(reversal.members[0]!.decayed).toBe(true)
  expect(reversal.members[0]!.firstSelectionStep).toBe(prior.members[0]!.firstSelectionStep)
  expect(reversal.members[0]!.selectorEValue).toEqual(prior.members[0]!.selectorEValue)
})

test('never restarts the test after a gap, policy change, broken bound or exhausted horizon', () => {
  const track = lead(25)
  expect(open(track, 27).blocked).toBe('gap')
  expect(open({ ...track, days: track.days.filter((_, i) => i !== 12) }, 25).blocked).toBe('gap')
  expect(open({ ...track, protocol: 'changed' }).blocked).toBe('protocol')
  expect(open({ ...track, days: [frame(0, { [first]: paired(-501) })] }).blocked).toBe('bound')
  expect(open(lead(252)).blocked).toBe('horizon')
  const plan = open(track)
  expect(() => closeChallenge(track, plan, frame(26))).toThrow()
  expect(() => closeChallenge(track, { ...plan, weights: { [first]: 900_000 } }, frame(25))).toThrow()
  expect(() => closeChallenge(track, { ...plan, now: 101 }, frame(25))).toThrow()
  expect(() => closeChallenge(track, plan, { ...frame(25), previous: date(23) })).toThrow()
  const altered = lead(25)
  altered.days[0] = frame(0)
  expect(() => closeChallenge(altered, plan, frame(25))).toThrow()
  expect(() => closeChallenge(track, plan, { session: date(25), previous: date(24), marks: {} })).toThrow()
})

test('an outage can never improve selection or be silently priced as cash', () => {
  const good = lead(26)
  const lost = closeChallenge(good, open(good), frame(26, { [first]: null, [tighter]: null }))
  expect(lost.close.iexBps).toBeNull()
  const after = open(lost.track)
  expect(after.weights).toEqual({})
  expect(after.members[0]!.missing).toBe(1)
  expect(after.members[0]!.activeDays).toBe(26)
})

test('shares the simulated NAV across distinct families, without leverage or double counting', () => {
  const strong = lead(30)
  for (const day of strong.days) {
    for (const [i, member] of challenge.members.entries()) day.marks[member.id] = paired(405 - i * 32)
  }
  const { weights, cashMicros } = open(strong)
  expect(Object.keys(weights)).toEqual(challenge.members.filter((m) => m.spreadBps === null).map((m) => m.id))
  expect(cashMicros + Object.values(weights).reduce((a, b) => a + b, 0)).toBe(1_000_000)
  expect(Math.max(...Object.values(weights))).toBeLessThanOrEqual(400_000)
  expect(weights[first]).toBeGreaterThan(weights[other]!)
})
