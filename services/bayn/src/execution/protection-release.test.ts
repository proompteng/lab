import { expect, test } from 'bun:test'
import { getNextSnapshot, initialTransition, type EventFrom } from 'xstate'

import { protectionReleaseCommitDeadlineAt } from './protection-close-basis'
import { protectionReleaseMachine } from './protection-release'

test('release only verifies after ordered basis, group, account and schema checks', () => {
  const initial = initialTransition(protectionReleaseMachine)[0]
  const basis = { type: 'CHECK_BASIS', cancelBound: true, postedInventory: true, knownGroup: true } as const
  const group = { type: 'CHECK_GROUP', brokerGroup: true, unchanged: true } as const
  const account = { type: 'CHECK_ACCOUNT', fresh: true, unchanged: true } as const
  const decode = { type: 'DECODE_READBACK', valid: true } as const
  const readGroup = getNextSnapshot(protectionReleaseMachine, initial, basis)
  const readAccount = getNextSnapshot(protectionReleaseMachine, readGroup, group)
  const decodeReadback = getNextSnapshot(protectionReleaseMachine, readAccount, account)
  const paths = [
    [initial, { ...basis, cancelBound: false }, 'cancel-binding'],
    [initial, { ...basis, postedInventory: false }, 'posted-inventory'],
    [initial, { ...basis, knownGroup: false }, 'known-group'],
    [readGroup, { ...group, brokerGroup: false }, 'broker-group'],
    [readGroup, { ...group, unchanged: false }, 'changed-group'],
    [readAccount, { ...account, fresh: false }, 'stale-readback'],
    [readAccount, { ...account, unchanged: false }, 'changed-account'],
    [decodeReadback, { ...decode, valid: false }, 'readback-shape'],
    [decodeReadback, decode, 'Verified'],
  ] as const
  const events: EventFrom<typeof protectionReleaseMachine>[] = [basis, group, account, decode]
  for (const [current, event] of [
    [initial, basis],
    [readGroup, group],
    [readAccount, account],
    [decodeReadback, decode],
  ] as const) {
    for (const other of events.filter(({ type }) => type !== event.type)) {
      expect(current.can(other)).toBe(false)
      expect(getNextSnapshot(protectionReleaseMachine, current, other)).toBe(current)
    }
  }
  for (const [current, event, target] of paths) {
    const next = getNextSnapshot(protectionReleaseMachine, current, event)
    expect(next.value).toBe(target)
    expect(next.status).toBe('done')
    for (const other of events) expect(getNextSnapshot(protectionReleaseMachine, next, other)).toBe(next)
  }
})

test('protectionReleaseCommitDeadlineAt bounds slow cancel closes from verified readback checkedAt', () => {
  const trigger = {
    commitDeadlineAt: '2026-12-29T18:01:50.849Z',
    evidence: { protocol: { maximumQuoteAgeMs: 10_000 } },
  }
  // Fast cancel: readback completes before trigger expiry keeps trigger deadline.
  expect(protectionReleaseCommitDeadlineAt(trigger, '2026-12-29T18:01:40.849Z')).toBe('2026-12-29T18:01:50.849Z')
  // Slow cancel (Dec 29 SMH shape): readback completes after trigger expiry extends from checkedAt.
  expect(protectionReleaseCommitDeadlineAt(trigger, '2026-12-29T18:01:55.849Z')).toBe('2026-12-29T18:02:05.849Z')
  // Fail closed on invalid timestamps or non-positive quote age.
  expect(
    protectionReleaseCommitDeadlineAt({ ...trigger, commitDeadlineAt: 'not-a-date' }, '2026-12-29T18:01:55.849Z'),
  ).toBeUndefined()
  expect(protectionReleaseCommitDeadlineAt(trigger, 'not-a-date')).toBeUndefined()
  expect(
    protectionReleaseCommitDeadlineAt(
      { ...trigger, evidence: { protocol: { maximumQuoteAgeMs: 0 } } },
      '2026-12-29T18:01:55.849Z',
    ),
  ).toBeUndefined()
  expect(
    protectionReleaseCommitDeadlineAt(
      { ...trigger, evidence: { protocol: { maximumQuoteAgeMs: -1 } } },
      '2026-12-29T18:01:55.849Z',
    ),
  ).toBeUndefined()
})
