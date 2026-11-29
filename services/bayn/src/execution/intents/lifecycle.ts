import { getNextSnapshot, initialTransition, setup } from 'xstate'

import { IntentState, RiskOutcome, type TerminalOutcome } from '../contracts'

export type IntentEvent =
  | { readonly type: 'RISK_DECIDED'; readonly outcome: RiskOutcome }
  | { readonly type: 'START_SUBMIT' }
  | { readonly type: 'START_CANCEL' }
  | { readonly type: 'SUBMIT_UNKNOWN' }
  | { readonly type: 'SUBMIT_REJECTED' }
  | { readonly type: 'SUBMIT_ACCEPTED'; readonly terminalOutcome: TerminalOutcome | undefined }
  | { readonly type: 'IDENTIFIED' }
  | { readonly type: 'RECOVERY_CONFIRMED'; readonly terminalOutcome: TerminalOutcome | undefined }

export const executionIntentMachine = setup({
  types: { events: {} as IntentEvent },
  guards: {
    riskApproved: ({ event }) => event.type === 'RISK_DECIDED' && event.outcome === RiskOutcome.Approved,
    terminalBrokerOrder: ({ event }) =>
      (event.type === 'SUBMIT_ACCEPTED' || event.type === 'RECOVERY_CONFIRMED') && event.terminalOutcome !== undefined,
  },
}).createMachine({
  id: 'executionIntent',
  initial: IntentState.Planned,
  states: {
    [IntentState.Planned]: {
      on: {
        RISK_DECIDED: [{ guard: 'riskApproved', target: IntentState.Approved }, { target: IntentState.Terminal }],
      },
    },
    [IntentState.Approved]: { on: { START_SUBMIT: IntentState.IoStarted } },
    [IntentState.IoStarted]: {
      on: {
        SUBMIT_UNKNOWN: IntentState.Unknown,
        SUBMIT_REJECTED: IntentState.Terminal,
        SUBMIT_ACCEPTED: [
          { guard: 'terminalBrokerOrder', target: IntentState.Terminal },
          { target: IntentState.Acknowledged },
        ],
      },
    },
    [IntentState.Unknown]: { on: { IDENTIFIED: IntentState.Recovered, START_CANCEL: IntentState.Unknown } },
    [IntentState.Recovered]: {
      on: {
        RECOVERY_CONFIRMED: [
          { guard: 'terminalBrokerOrder', target: IntentState.Terminal },
          { target: IntentState.Acknowledged },
        ],
      },
    },
    [IntentState.Acknowledged]: {
      on: {
        START_CANCEL: IntentState.Acknowledged,
        RECOVERY_CONFIRMED: [
          { guard: 'terminalBrokerOrder', target: IntentState.Terminal },
          { target: IntentState.Acknowledged },
        ],
      },
    },
    [IntentState.Terminal]: { type: 'final' },
  },
})

export const initialIntentState = (): IntentState => initialTransition(executionIntentMachine)[0].value

/** A same-state destination verifies the command but does not require a row update. */
export const nextIntentState = (value: IntentState, event: IntentEvent): IntentState | undefined => {
  const snapshot = executionIntentMachine.resolveState({ value })
  return snapshot.can(event) ? getNextSnapshot(executionIntentMachine, snapshot, event).value : undefined
}
