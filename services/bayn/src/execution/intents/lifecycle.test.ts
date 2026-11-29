import { expect, test } from 'bun:test'

import { IntentState as S, RiskOutcome, TerminalOutcome } from '../contracts'
import { executionIntentMachine, initialIntentState, nextIntentState, type IntentEvent } from './lifecycle'

test('intent transitions cover both guard branches and reject every other state and event pair', () => {
  const cases: readonly { event: IntentEvent; transitions: Partial<Record<S, S>> }[] = [
    { event: { type: 'RISK_DECIDED', outcome: RiskOutcome.Approved }, transitions: { [S.Planned]: S.Approved } },
    { event: { type: 'RISK_DECIDED', outcome: RiskOutcome.Blocked }, transitions: { [S.Planned]: S.Terminal } },
    { event: { type: 'START_SUBMIT' }, transitions: { [S.Approved]: S.IoStarted } },
    { event: { type: 'START_CANCEL' }, transitions: { [S.Unknown]: S.Unknown, [S.Acknowledged]: S.Acknowledged } },
    { event: { type: 'SUBMIT_UNKNOWN' }, transitions: { [S.IoStarted]: S.Unknown } },
    { event: { type: 'SUBMIT_REJECTED' }, transitions: { [S.IoStarted]: S.Terminal } },
    { event: { type: 'SUBMIT_ACCEPTED', terminalOutcome: undefined }, transitions: { [S.IoStarted]: S.Acknowledged } },
    {
      event: { type: 'SUBMIT_ACCEPTED', terminalOutcome: TerminalOutcome.Filled },
      transitions: { [S.IoStarted]: S.Terminal },
    },
    { event: { type: 'IDENTIFIED' }, transitions: { [S.Unknown]: S.Recovered } },
    {
      event: { type: 'RECOVERY_CONFIRMED', terminalOutcome: undefined },
      transitions: { [S.Recovered]: S.Acknowledged, [S.Acknowledged]: S.Acknowledged },
    },
    {
      event: { type: 'RECOVERY_CONFIRMED', terminalOutcome: TerminalOutcome.Canceled },
      transitions: { [S.Recovered]: S.Terminal, [S.Acknowledged]: S.Terminal },
    },
  ]
  expect(String(initialIntentState())).toBe('PLANNED')
  for (const state of Object.values(S)) {
    expect(executionIntentMachine.resolveState({ value: state }).status).toBe(state === S.Terminal ? 'done' : 'active')
    for (const { event, transitions } of cases) {
      expect(nextIntentState(state, event)).toBe(transitions[state])
    }
  }
})
