import { createActor, setup } from 'xstate'

export type XenonPrewarmPhase =
  | 'Idle'
  | 'DeferredSettling'
  | 'WarmedUnverified'
  | 'VerifyingPreOpen'
  | 'VerifiedForSession'
  | 'DegradedStaleAtOpen'

export const xenonPrewarmMachine = setup({
  types: {
    events: {} as
      | { readonly type: 'PRIOR_SESSION_SETTLING' }
      | { readonly type: 'WARMED_BEFORE_WINDOW' }
      | { readonly type: 'ENTER_PREOPEN_VERIFY' }
      | { readonly type: 'VERIFIED_FOR_SESSION' }
      | { readonly type: 'VERIFY_FAILED_AT_OPEN' }
      | { readonly type: 'SESSION_ROLLED' },
  },
}).createMachine({
  id: 'bayn.xenonPrewarm',
  initial: 'Idle',
  states: {
    Idle: {
      on: {
        PRIOR_SESSION_SETTLING: { target: 'DeferredSettling' },
        WARMED_BEFORE_WINDOW: { target: 'WarmedUnverified' },
        ENTER_PREOPEN_VERIFY: { target: 'VerifyingPreOpen' },
        VERIFIED_FOR_SESSION: { target: 'VerifiedForSession' },
      },
    },
    DeferredSettling: {
      on: {
        WARMED_BEFORE_WINDOW: { target: 'WarmedUnverified' },
        ENTER_PREOPEN_VERIFY: { target: 'VerifyingPreOpen' },
        SESSION_ROLLED: { target: 'Idle' },
      },
    },
    WarmedUnverified: {
      on: {
        ENTER_PREOPEN_VERIFY: { target: 'VerifyingPreOpen' },
        VERIFY_FAILED_AT_OPEN: { target: 'DegradedStaleAtOpen' },
        SESSION_ROLLED: { target: 'Idle' },
      },
    },
    VerifyingPreOpen: {
      on: {
        VERIFIED_FOR_SESSION: { target: 'VerifiedForSession' },
        VERIFY_FAILED_AT_OPEN: { target: 'DegradedStaleAtOpen' },
        SESSION_ROLLED: { target: 'Idle' },
      },
    },
    VerifiedForSession: {
      on: {
        SESSION_ROLLED: { target: 'Idle' },
      },
    },
    DegradedStaleAtOpen: {
      on: {
        VERIFIED_FOR_SESSION: { target: 'VerifiedForSession' },
        SESSION_ROLLED: { target: 'Idle' },
      },
    },
  },
})

export const classifyXenonPrewarmState = (input: {
  readonly alreadyCached: boolean
  readonly inPreOpenVerifyWindow: boolean
  readonly openReached: boolean
  readonly verifiedForSession: boolean
}): XenonPrewarmPhase => {
  const actor = createActor(xenonPrewarmMachine).start()
  if (input.verifiedForSession) {
    actor.send({ type: 'VERIFIED_FOR_SESSION' })
  } else if (input.alreadyCached && input.openReached) {
    actor.send({ type: 'WARMED_BEFORE_WINDOW' })
    actor.send({ type: 'VERIFY_FAILED_AT_OPEN' })
  } else if (input.alreadyCached && input.inPreOpenVerifyWindow) {
    actor.send({ type: 'WARMED_BEFORE_WINDOW' })
    actor.send({ type: 'ENTER_PREOPEN_VERIFY' })
  } else if (input.alreadyCached) {
    actor.send({ type: 'WARMED_BEFORE_WINDOW' })
  }
  const value = actor.getSnapshot().value as XenonPrewarmPhase
  actor.stop()
  return value
}
