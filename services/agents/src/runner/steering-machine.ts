import { assign, emit, enqueueActions, setup } from 'xstate'

import type { AgentRunSteeringDirective as Directive, SteeringAck } from '../steering/schema'
import type { SteeringRecoveryState } from './session-recovery'

export type TerminalAck = SteeringAck & { status: 'applied' | 'rejected' }
type Delivery = { stage: 'claiming' | 'applying'; directive: Directive }
type Work =
  | { stage: 'queued' | 'starting'; directive: Directive }
  | { stage: 'ack'; directive: Directive; ack: TerminalAck }
type Turn = { threadId: string; turnId: string }
type Context = {
  after: number
  handled: ReadonlyMap<string, number>
  appliedIds: ReadonlySet<string>
  delivery?: Delivery
  work: ReadonlyMap<string, Work>
  gateSeq: number
  turn?: Turn & { stage: 'active' | 'interrupting' }
  completed: ReadonlySet<string>
  steerSupport: 'unknown' | 'unsupported'
  suspendedGoal?: string
}

export type SteeringEvent =
  | { type: 'hydrate'; state: SteeringRecoveryState }
  | { type: 'offer'; directive: Directive }
  | { type: 'claim'; id: string; result: 'delivered' | 'missing' | 'retry' }
  | { type: 'result'; id: string; result: 'applied' | 'follow-up' | 'rejected'; note?: string }
  | { type: 'checkpoint'; after: number }
  | { type: 'gate'; directive: Directive }
  | { type: 'boundary' }
  | { type: 'take' }
  | { type: 'settle'; id: string; ack: TerminalAck }
  | { type: 'acknowledged'; id: string }
  | { type: 'seal' }
  | { type: 'abort' }
  | ({ type: 'turnStarted'; source: 'notification' | 'response' } & Turn)
  | ({ type: 'turnEnded' } & Turn)
  | ({ type: 'interrupting' } & Turn)
  | { type: 'steerUnsupported' }
  | { type: 'goalSuspending'; threadId: string }
  | { type: 'goalResumed' }

type SteeringEmission =
  | { type: 'directive'; directive: Directive; status: 'delivered' | TerminalAck['status'] }
  | { type: 'paused'; value: boolean }

const turnKey = ({ threadId, turnId }: Turn) => JSON.stringify([threadId, turnId])
const isTurn = (current: Turn | undefined, target: Turn) =>
  current?.threadId === target.threadId && current.turnId === target.turnId
const finishedAck = { status: 'rejected', note: 'Runner finished before applying the directive' } as const
const followUpAck = { status: 'rejected', note: 'Runner finished before starting the follow-up' } as const

const initial = (): Context => ({
  after: 0,
  handled: new Map(),
  appliedIds: new Set(),
  work: new Map(),
  gateSeq: 0,
  completed: new Set(),
  steerSupport: 'unknown',
})

const MAX_APPLIED_IDS = 128

const withAppliedId = (existing: ReadonlySet<string>, id: string): ReadonlySet<string> => {
  const next = new Set(existing)
  next.delete(id)
  next.add(id)
  while (next.size > MAX_APPLIED_IDS) {
    const oldest = next.values().next().value
    if (oldest === undefined) break
    next.delete(oldest)
  }
  return next
}

export const steeringMachine = setup({
  types: {
    context: {} as Context,
    events: {} as SteeringEvent,
    emitted: {} as SteeringEmission,
  },
  guards: {
    unseen: ({ context, event }) =>
      event.type === 'offer' &&
      !context.delivery &&
      event.directive.seq > context.after &&
      !context.handled.has(event.directive.id) &&
      !context.appliedIds.has(event.directive.id),
    hydratePaused: ({ event }) => event.type === 'hydrate' && event.state.paused,
    claiming: ({ context, event }) =>
      event.type === 'claim' && context.delivery?.stage === 'claiming' && context.delivery.directive.id === event.id,
    applying: ({ context, event }) =>
      event.type === 'result' && context.delivery?.stage === 'applying' && context.delivery.directive.id === event.id,
    newPause: ({ context, event }) =>
      event.type === 'gate' && event.directive.mode === 'pause' && event.directive.seq > context.gateSeq,
    newResume: ({ context, event }) =>
      event.type === 'gate' && event.directive.mode === 'resume' && event.directive.seq > context.gateSeq,
  },
  actions: {
    hydrate: assign(({ context, event }) => {
      if (event.type !== 'hydrate') return {}
      let appliedIds = context.appliedIds
      for (const id of event.state.appliedDirectiveIds) appliedIds = withAppliedId(appliedIds, id)
      return {
        after: Math.max(context.after, event.state.checkpointAfterSeq),
        gateSeq: Math.max(context.gateSeq, event.state.gateSeq),
        appliedIds,
      }
    }),
    offer: assign(({ event }) =>
      event.type === 'offer' ? { delivery: { stage: 'claiming', directive: event.directive } } : {},
    ),
    checkpoint: assign(({ context, event }) => {
      if (event.type !== 'checkpoint' || event.after <= context.after) return {}
      return {
        after: event.after,
        handled: new Map([...context.handled].filter(([, seq]) => seq > event.after)),
      }
    }),
    claimed: enqueueActions(({ context, event, enqueue }) => {
      if (event.type !== 'claim' || !context.delivery) return
      const { directive } = context.delivery
      if (event.result === 'retry') {
        enqueue.assign({ delivery: undefined })
        return
      }
      const handled = new Map(context.handled).set(directive.id, directive.seq)
      enqueue.assign({ handled, delivery: event.result === 'delivered' ? { stage: 'applying', directive } : undefined })
      if (event.result === 'delivered') enqueue.emit({ type: 'directive', directive, status: 'delivered' })
    }),
    rejectLateClaim: enqueueActions(({ context, event, enqueue }) => {
      if (event.type !== 'claim' || !context.delivery) return
      const { directive } = context.delivery
      enqueue.assign({ delivery: undefined })
      if (event.result !== 'delivered') return
      const work = new Map(context.work).set(directive.id, { stage: 'ack', directive, ack: finishedAck })
      enqueue.assign({ work })
      enqueue.emit({ type: 'directive', directive, status: 'delivered' })
      enqueue.emit({ type: 'directive', directive, status: 'rejected' })
    }),
    finishAction: enqueueActions(({ context, event, enqueue }, { sealed }: { sealed: boolean }) => {
      if (event.type !== 'result' || !context.delivery) return
      const { directive } = context.delivery
      const work = new Map(context.work)
      if (event.result === 'follow-up' && !sealed) {
        work.set(directive.id, { stage: 'queued', directive })
        enqueue.assign({ delivery: undefined, work })
      } else {
        const ack =
          event.result === 'follow-up'
            ? followUpAck
            : {
                status: event.result,
                ...(event.note ? { note: event.note } : {}),
              }
        work.set(directive.id, { stage: 'ack', directive, ack })
        enqueue.emit({ type: 'directive', directive, status: ack.status })
        if (ack.status === 'applied') enqueue.raise({ type: 'gate', directive })
        enqueue.assign({
          delivery: undefined,
          work,
          ...(ack.status === 'applied' ? { appliedIds: withAppliedId(context.appliedIds, directive.id) } : {}),
        })
      }
    }),
    rememberGate: assign(({ event }) => (event.type === 'gate' ? { gateSeq: event.directive.seq } : {})),
    take: assign(({ context }) => ({
      work: new Map(
        [...context.work].map(([id, item]) => [id, item.stage === 'queued' ? { ...item, stage: 'starting' } : item]),
      ),
    })),
    settle: enqueueActions(({ context, event, enqueue }) => {
      if (event.type !== 'settle') return
      const item = context.work.get(event.id)
      if (item?.stage !== 'starting') return
      enqueue.assign({
        work: new Map(context.work).set(event.id, { ...item, stage: 'ack', ack: event.ack }),
        ...(event.ack.status === 'applied' ? { appliedIds: withAppliedId(context.appliedIds, event.id) } : {}),
      })
      enqueue.emit({ type: 'directive', directive: item.directive, status: event.ack.status })
    }),
    ack: assign(({ context, event }) => {
      if (event.type !== 'acknowledged' || context.work.get(event.id)?.stage !== 'ack') return {}
      const work = new Map(context.work)
      work.delete(event.id)
      return { work }
    }),
    seal: enqueueActions(({ context, enqueue }) => {
      const work = new Map(context.work)
      for (const [id, item] of work) {
        if (item.stage === 'ack') continue
        work.set(id, { ...item, stage: 'ack', ack: followUpAck })
        enqueue.emit({ type: 'directive', directive: item.directive, status: 'rejected' })
      }
      enqueue.assign({ work })
    }),
    turnStarted: assign(({ context, event }) => {
      if (
        event.type !== 'turnStarted' ||
        context.completed.has(turnKey(event)) ||
        isTurn(context.turn, event) ||
        (event.source === 'response' && context.turn)
      )
        return {}
      return { turn: { threadId: event.threadId, turnId: event.turnId, stage: 'active' } }
    }),
    turnEnded: assign(({ context, event }) =>
      event.type === 'turnEnded'
        ? {
            completed: new Set(context.completed).add(turnKey(event)),
            turn: isTurn(context.turn, event) ? undefined : context.turn,
          }
        : {},
    ),
    interrupting: assign(({ context, event }) =>
      event.type === 'interrupting' && isTurn(context.turn, event)
        ? {
            turn: { threadId: event.threadId, turnId: event.turnId, stage: 'interrupting' },
          }
        : {},
    ),
    reset: assign(initial),
  },
}).createMachine({
  initial: 'open',
  context: initial,
  on: {
    abort: { target: '.aborted', actions: 'reset' },
  },
  states: {
    open: {
      initial: 'running',
      on: {
        offer: { guard: 'unseen', actions: 'offer' },
        claim: { guard: 'claiming', actions: 'claimed' },
        result: { guard: 'applying', actions: { type: 'finishAction', params: { sealed: false } } },
        checkpoint: { actions: 'checkpoint' },
        settle: { actions: 'settle' },
        acknowledged: { actions: 'ack' },
        seal: { target: 'sealed', actions: 'seal' },
        turnStarted: { actions: 'turnStarted' },
        turnEnded: { actions: 'turnEnded' },
        interrupting: { actions: 'interrupting' },
        steerUnsupported: { actions: assign({ steerSupport: 'unsupported' }) },
        goalSuspending: { actions: assign({ suspendedGoal: ({ event }) => event.threadId }) },
        goalResumed: { actions: assign({ suspendedGoal: undefined }) },
      },
      states: {
        running: {
          on: {
            hydrate: [{ guard: 'hydratePaused', target: 'hold', actions: 'hydrate' }, { actions: 'hydrate' }],
            take: { actions: 'take' },
            gate: [
              { guard: 'newPause', target: 'hold', actions: 'rememberGate' },
              { guard: 'newResume', actions: 'rememberGate' },
            ],
          },
        },
        hold: {
          tags: 'holding',
          initial: 'requested',
          on: {
            hydrate: { actions: 'hydrate' },
            gate: [
              { guard: 'newResume', target: 'running', actions: 'rememberGate' },
              { guard: 'newPause', actions: 'rememberGate' },
            ],
          },
          states: {
            requested: { on: { boundary: 'paused' } },
            paused: {
              entry: emit({ type: 'paused', value: true }),
              exit: emit({ type: 'paused', value: false }),
            },
          },
        },
      },
    },
    sealed: {
      on: {
        claim: { guard: 'claiming', actions: 'rejectLateClaim' },
        result: { guard: 'applying', actions: { type: 'finishAction', params: { sealed: true } } },
        acknowledged: { actions: 'ack' },
      },
    },
    aborted: { type: 'final' },
  },
})
