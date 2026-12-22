import { createActor, setup } from 'xstate'

export type V4ShadowExitReasonKind = 'PROFIT_TARGET' | 'PROTECTIVE_STOP' | 'OPPOSITE_BAND' | 'TIMED_FLATTEN'

export const v4ShadowSessionMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'WINDOW_SELECTED' }
      | { readonly type: 'WARMUP_DUE' }
      | { readonly type: 'BASELINE_WARMED' }
      | { readonly type: 'PENDING_CUT_FOUND' }
      | { readonly type: 'PENDING_CUT_SETTLED' }
      | { readonly type: 'TICK_DUE' }
      | { readonly type: 'TICK_PRODUCED_CUT' }
      | { readonly type: 'NO_MORE_TICKS' }
      | { readonly type: 'CLOSE_REACHED' }
      | { readonly type: 'AUDIT_COMPLETED' },
  },
}).createMachine({
  id: 'bayn.v4ShadowSession',
  initial: 'DiscoveringCalendar',
  states: {
    DiscoveringCalendar: {
      on: {
        WINDOW_SELECTED: { target: 'WaitingWarmup' },
      },
    },
    WaitingWarmup: {
      on: {
        WARMUP_DUE: { target: 'WarmingBaseline' },
        CLOSE_REACHED: { target: 'PostCloseAudit' },
      },
    },
    WarmingBaseline: {
      on: {
        BASELINE_WARMED: { target: 'WaitingMinute' },
      },
    },
    WaitingMinute: {
      on: {
        PENDING_CUT_FOUND: { target: 'DrainingPendingCut' },
        TICK_DUE: { target: 'EvaluatingTick' },
        NO_MORE_TICKS: { target: 'PostCloseAudit' },
        CLOSE_REACHED: { target: 'PostCloseAudit' },
      },
    },
    DrainingPendingCut: {
      on: {
        PENDING_CUT_SETTLED: { target: 'WaitingMinute' },
      },
    },
    EvaluatingTick: {
      on: {
        TICK_PRODUCED_CUT: { target: 'AwaitingForwardQuotes' },
        NO_MORE_TICKS: { target: 'PostCloseAudit' },
      },
    },
    AwaitingForwardQuotes: {
      on: {
        PENDING_CUT_SETTLED: { target: 'WaitingMinute' },
      },
    },
    PostCloseAudit: {
      on: {
        PENDING_CUT_FOUND: { target: 'DrainingPendingCut' },
        AUDIT_COMPLETED: { target: 'SessionSealed' },
      },
    },
    SessionSealed: {
      on: {
        WINDOW_SELECTED: { target: 'WaitingWarmup' },
      },
    },
  },
})

export const v4ShadowTicketMachine = setup({
  types: {
    context: {} as {
      readonly immutableExitReason: V4ShadowExitReasonKind | null
    },
    events: {} as
      | { readonly type: 'ENTRY_FILLED' }
      | { readonly type: 'ENTRY_UNFILLED_AUDIT_ONLY' }
      | { readonly type: 'TRIGGER_EXIT'; readonly reason: V4ShadowExitReasonKind }
      | { readonly type: 'EXIT_SETTLED' },
  },
}).createMachine({
  id: 'bayn.v4ShadowTicket',
  initial: 'PendingEntry',
  context: { immutableExitReason: null },
  states: {
    PendingEntry: {
      on: {
        ENTRY_FILLED: { target: 'OpenFilled' },
        ENTRY_UNFILLED_AUDIT_ONLY: { target: 'OpenAuditOnly' },
      },
    },
    OpenFilled: {
      on: {
        TRIGGER_EXIT: { target: 'ExitTriggeredAwaitingQuote' },
      },
    },
    OpenAuditOnly: {
      on: {
        TRIGGER_EXIT: { target: 'ExitTriggeredAwaitingQuote' },
      },
    },
    ExitTriggeredAwaitingQuote: {
      on: {
        // Re-evaluating an already-triggered exit keeps the original exit reason immutable.
        TRIGGER_EXIT: { target: 'ExitTriggeredAwaitingQuote' },
        EXIT_SETTLED: { target: 'Closed' },
      },
    },
    Closed: {
      type: 'final',
    },
  },
})

export const decideV4TicketExitReason = (input: {
  readonly existingExitReason: V4ShadowExitReasonKind | null
  readonly flattenReached: boolean
  readonly freshSignalReason: V4ShadowExitReasonKind | null
}): V4ShadowExitReasonKind | null => {
  // Preserve any previously triggered stop/target/band exit across quote retries even if flattenMinute arrives.
  if (input.existingExitReason !== null) return input.existingExitReason
  if (input.flattenReached) return 'TIMED_FLATTEN'
  return input.freshSignalReason
}

export const intradayShadowSessionMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'WINDOW_SELECTED' }
      | { readonly type: 'WARMED' }
      | { readonly type: 'PENDING_CUT_FOUND' }
      | { readonly type: 'PENDING_SETTLED' }
      | { readonly type: 'CUT_RECORDED' }
      | { readonly type: 'CLOSE_REACHED' }
      | { readonly type: 'AUDIT_COMPLETED' },
  },
}).createMachine({
  id: 'bayn.intradayShadowSession',
  initial: 'DiscoveringCalendar',
  states: {
    DiscoveringCalendar: {
      on: {
        WINDOW_SELECTED: { target: 'PreOpenWarmup' },
      },
    },
    PreOpenWarmup: {
      on: {
        WARMED: { target: 'IntradayTick' },
        CLOSE_REACHED: { target: 'PostCloseAudit' },
      },
    },
    IntradayTick: {
      on: {
        PENDING_CUT_FOUND: { target: 'DrainingPendingCut' },
        CUT_RECORDED: { target: 'PendingForwardSettlement' },
        CLOSE_REACHED: { target: 'PostCloseAudit' },
      },
    },
    DrainingPendingCut: {
      on: {
        PENDING_SETTLED: { target: 'IntradayTick' },
      },
    },
    PendingForwardSettlement: {
      on: {
        PENDING_SETTLED: { target: 'IntradayTick' },
      },
    },
    PostCloseAudit: {
      on: {
        PENDING_CUT_FOUND: { target: 'DrainingPendingCut' },
        AUDIT_COMPLETED: { target: 'Sealed' },
      },
    },
    Sealed: {
      on: {
        WINDOW_SELECTED: { target: 'PreOpenWarmup' },
      },
    },
  },
})

export const scorecardRefreshMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'ARM' }
      | { readonly type: 'SAME_SESSION_MANUAL_REBIND' }
      | { readonly type: 'REFRESH_FAILED_RETRYABLE' }
      | { readonly type: 'REFRESH_SUCCEEDED' }
      | { readonly type: 'REFRESH_EXHAUSTED' }
      | { readonly type: 'DISPLACED' },
  },
}).createMachine({
  id: 'bayn.scorecardRefresh',
  initial: 'Idle',
  states: {
    Idle: {
      on: {
        ARM: { target: 'Armed' },
      },
    },
    Armed: {
      on: {
        SAME_SESSION_MANUAL_REBIND: { target: 'Armed' },
        REFRESH_FAILED_RETRYABLE: { target: 'Retrying' },
        REFRESH_SUCCEEDED: { target: 'Settled' },
        REFRESH_EXHAUSTED: { target: 'Exhausted' },
        DISPLACED: { target: 'Displaced' },
      },
    },
    Retrying: {
      on: {
        SAME_SESSION_MANUAL_REBIND: { target: 'Retrying' },
        REFRESH_FAILED_RETRYABLE: { target: 'Retrying' },
        REFRESH_SUCCEEDED: { target: 'Settled' },
        REFRESH_EXHAUSTED: { target: 'Exhausted' },
        DISPLACED: { target: 'Displaced' },
      },
    },
    Settled: {
      type: 'final',
    },
    Exhausted: {
      on: {
        ARM: { target: 'Retrying' },
      },
    },
    Displaced: {
      type: 'final',
    },
  },
})

export const verifyShadowMachinesInstantiate = (): readonly string[] => {
  const names: string[] = []
  for (const machine of [
    v4ShadowSessionMachine,
    v4ShadowTicketMachine,
    intradayShadowSessionMachine,
    scorecardRefreshMachine,
  ]) {
    const actor = createActor(machine).start()
    names.push(`${machine.id}:${String(actor.getSnapshot().value)}`)
    actor.stop()
  }
  return names
}
