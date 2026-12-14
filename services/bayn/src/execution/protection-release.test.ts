import { expect, test } from 'bun:test'
import { getNextSnapshot, initialTransition, type EventFrom } from 'xstate'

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
