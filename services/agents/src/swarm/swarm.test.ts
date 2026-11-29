import { describe, expect, it, vi } from 'vitest'

import { findStall } from './reconciler'
import { boardRead, memberName, swarmAction, waitInput, workerName } from './schema'
import { mentionsOf, redactBoardText, type Member } from './state'

describe('Swarm tool contracts', () => {
  it('rejects ambiguous pagination, out-of-range int64s, unsafe JSON integers and invalid assignments', () => {
    for (const input of [
      { status: true, seqs: [1] },
      { since: 0, seqs: ['1'] },
      { since: 9007199254740992 },
      { since: '9223372036854775808' },
      { limit: 101 },
    ])
      expect(boardRead.safeParse(input).success).toBe(false)
    expect(boardRead.parse({ since: '9223372036854775807' }).since).toBe('9223372036854775807')
    expect(waitInput.parse({ since: 0 })).toEqual({ since: '0', mentions_only: true })
    for (const name of ['all', 'coordinator', 'coordinator-1', 'human', 'monitor', 'NAME', 'x'.repeat(25)]) {
      expect(workerName.safeParse(name).success).toBe(false)
    }
    expect(memberName.safeParse('coordinator').success).toBe(true)
    expect(workerName.safeParse('worker_1').success).toBe(true)
    expect(swarmAction.safeParse({ action: 'add', name: 'worker', n: 2, tasks: ['one'], brief: 'work' }).success).toBe(
      false,
    )
    expect(swarmAction.safeParse({ action: 'model', name: 'worker', reason: 'quota' }).success).toBe(false)
  })

  it('recognizes exact roster mentions but not emails, URL credentials, or partial prefixes', () => {
    const text = [
      '(@worker), @all @worker hello@other.test @worker-extra.',
      'https://user:pass@example.net @' + 'x'.repeat(25),
    ].join('\n')
    expect(mentionsOf(redactBoardText(text))).toEqual(['worker', 'all', 'worker-extra'])
  })
})

describe('Stall selection', () => {
  const now = Date.parse('2026-11-28T22:30:00Z')
  const stale = '2026-11-28T22:24:00Z'
  const member = (name: string, state: Member['state'], unresolved = true) =>
    ({
      name,
      state,
      unresolved,
      stateSince: stale,
      run: { phase: 'Running' },
    }) as Member
  const inspect = vi.fn(async () => ({
    phase: 'Running',
    heartbeatAt: stale,
    lastActivityAt: stale,
    telemetryError: null,
    elapsedMs: 360_000,
  }))
  it('targets the coordinator once if all active members are blocked, but ignores resolved and killed work', async () => {
    expect(
      await findStall(
        [member('coordinator', 'waiting', false), member('helper', 'waiting'), member('gone', 'killed')],
        300_000,
        now,
        inspect,
      ),
    ).toMatchObject({ name: 'coordinator', reason: 'parked' })
    expect(
      await findStall([member('coordinator', 'waiting', false), member('gone', 'killed')], 300_000, now, inspect),
    ).toBeNull()
  })

  it('distinguishes an inactive runner from one that recently posted or whose telemetry is unavailable', async () => {
    expect(await findStall([member('helper', 'working')], 300_000, now, inspect)).toMatchObject({
      name: 'helper',
      reason: 'inactive',
    })
    const working = { ...member('helper', 'working'), lastPost: { at: new Date(now - 5000).toISOString(), seq: '9' } }
    expect(await findStall([working], 300_000, now, inspect)).toBeNull()
    expect(
      await findStall([member('helper', 'working')], 300_000, now, async () => ({
        ...(await inspect()),
        telemetryError: 'Kubernetes unavailable',
      })),
    ).toBeNull()
  })
})
