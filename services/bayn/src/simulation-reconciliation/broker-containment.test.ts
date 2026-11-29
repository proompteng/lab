import { expect, test } from 'bun:test'
import { Cause } from 'effect'
import { getNextSnapshot, initialTransition } from 'xstate'

import { BrokerReadError, BrokerReadErrorKind } from '../broker/alpaca/failures'
import { brokerContainmentMachine, decideContainment } from './broker-containment'
import { incompletePassReason } from './broker-reconciler-model'

test('only interruption and retryable broker-read failures preserve standing authority', () => {
  const retryable = Cause.fail(
    new BrokerReadError({
      operation: 'preflight',
      kind: BrokerReadErrorKind.Timeout,
      message: 'broker timed out',
      retryable: true,
    }),
  )
  const denied = Cause.fail(
    new BrokerReadError({
      operation: 'preflight',
      kind: BrokerReadErrorKind.Timeout,
      message: 'broker failed',
      retryable: false,
    }),
  )
  const fatal = Cause.die(new Error('invariant'))
  const initial = initialTransition(brokerContainmentMachine)[0]
  const cases = [
    [Cause.interrupt(), 'PreserveAuthority'],
    [retryable, 'PreserveAuthority'],
    [denied, 'RestrictAuthority'],
    [fatal, 'RestrictAuthority'],
    [Cause.combine(retryable, fatal), 'RestrictAuthority'],
  ] as const
  for (const [cause, expected] of cases) {
    const next = getNextSnapshot(brokerContainmentMachine, initial, { type: 'PASS_FAILED', cause })
    expect(next.value).toBe(expected)
    expect(next.status).toBe('done')
    expect(decideContainment(cause)).toEqual(
      expected === 'PreserveAuthority' ? { _tag: expected } : { _tag: expected, reason: incompletePassReason },
    )
    for (const [later] of cases) {
      expect(getNextSnapshot(brokerContainmentMachine, next, { type: 'PASS_FAILED', cause: later })).toBe(next)
    }
  }
})
