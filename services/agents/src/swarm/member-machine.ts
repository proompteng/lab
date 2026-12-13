import { assign, setup, transition } from 'xstate'

import { deriveSwarmOperationId, type SwarmMemberCheckpoint, type SwarmWriteOutcome } from './durable'
import type { BoardPost } from './schema'
import { addressedTo, after, type Member } from './state'

type Context = Omit<Member, 'state' | 'replace'>
type Run = NonNullable<Member['run']>
type Reservation = { at: string; nonce: string; operationId?: string; parentOperationId?: string }
type RunObservation = { uid: string; phase: string; terminal: boolean; deleting: boolean }
type Plan =
  | { type: 'createRun'; run: Run }
  | { type: 'deleteRun'; run: Run; uid: string; preserveSession: boolean }
  | { type: 'checkDrain'; run: Run }
  | { type: 'cleanupWorkspace' }

export type MemberEvent =
  | ({ type: 'assign'; seq: string } & Reservation)
  | ({ type: 'retry'; seq?: string } & Reservation)
  | { type: 'post'; post: BoardPost; urgent: boolean; nonce: string }
  | {
      type: 'wait'
      wait: NonNullable<Member['wait']>
      previousId?: string
      runNonce: string
      ready: boolean
      at: string
    }
  | ({
      type: 'replace'
      by: string
      seq: string
      profile: Pick<Member, 'provider' | 'model' | 'agentRef'>
    } & Reservation)
  | { type: 'kill'; cleanupWorkspace: boolean; at: string }
  | {
      type: 'reconcile'
      runNonce?: string
      run: RunObservation | null
      inputDigest?: string
      restateInvocationId?: string
    }
  | {
      type: 'markWriteOutcome'
      runNonce: string
      writeOutcome: SwarmWriteOutcome
      inputDigest?: string
      restateInvocationId?: string
    }
  | ({
      type: 'drained'
      runNonce: string
      observed: RunObservation | null
      session?: string
      checkpoint?: SwarmMemberCheckpoint
    } & Reservation)
  | { type: 'savedSession'; runNonce: string; session?: string }
  | { type: 'steered'; runNonce: string; seq: string }
  | { type: 'workspaceDeleted' }

const resolveOperationId = (context: Context, seq: string, explicit?: string) =>
  explicit ?? deriveSwarmOperationId(context.workspaceClaim, context.name, seq)

const reserve = (
  context: Context,
  seq: string,
  { at, nonce, operationId, parentOperationId }: Reservation,
): Partial<Context> => ({
  attempt: context.attempt + 1,
  run: {
    name: `${context.workspaceClaim}-${context.attempt + 1}`,
    nonce,
    provider: context.provider,
    activatedThrough: seq,
    operationId: resolveOperationId(context, seq, operationId),
    ...(parentOperationId ? { parentOperationId } : {}),
    writeOutcome: 'reserved',
  },
  stateSince: at,
  wait: undefined,
  pendingSteer: undefined,
})

const newAddress = (member: Context, post: BoardPost) =>
  addressedTo(post, member.name) && after(post.seq, member.addressed)

const recordPost = (context: Context, post: BoardPost): Partial<Context> => {
  if (context.name === post.sender && after(post.seq, context.lastPost?.seq ?? '0')) {
    return {
      lastPost: { seq: post.seq, at: post.createdAt },
      unresolved: post.kind === 'handoff' && !after(context.addressed, post.seq) ? false : context.unresolved,
    }
  }
  return newAddress(context, post)
    ? { addressed: post.seq, unresolved: context.unresolved || post.kind === 'message' || post.kind === 'brief' }
    : {}
}

const sameRun = (context: Context, runNonce: string | undefined) => context.run?.nonce === runNonce
const newReplacement = (context: Context, event: MemberEvent): event is Extract<MemberEvent, { type: 'replace' }> =>
  event.type === 'replace' && after(event.seq, context.addressed)
const missingOrTerminal = (observed: RunObservation | null, run: Run) =>
  observed ? observed.terminal : Boolean(run.uid)
const sessionFor = (run: Run | undefined, id: string | undefined) =>
  run && id && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id) ? { id, provider: run.provider } : undefined
const runLost = (context: Context, event: Extract<MemberEvent, { type: 'reconcile' }>) =>
  context.run && sameRun(context, event.runNonce) && missingOrTerminal(event.run, context.run)
const canWait = (context: Context, event: Extract<MemberEvent, { type: 'wait' }>) =>
  sameRun(context, event.runNonce) &&
  !after(context.seen, event.wait.since) &&
  (event.previousId === undefined || context.wait?.id === event.previousId)

const plan = (type: 'createRun' | 'checkDrain') => ({
  type: 'plan' as const,
  params: ({ context }: { context: Context }): Plan => ({ type, run: context.run! }),
})
const deleteRun = (keepSession: boolean) => ({
  type: 'plan' as const,
  params: ({ context, event }: { context: Context; event: MemberEvent }): Plan => {
    if (event.type !== 'reconcile' || !context.run || !event.run) throw new Error('No observed swarm run to delete')
    return {
      type: 'deleteRun',
      run: context.run,
      uid: event.run.uid,
      preserveSession: keepSession && event.run.phase === 'Running' && context.run.provider === context.provider,
    }
  },
})
const runtime = {
  reconcile: [
    { guard: 'runLost', actions: plan('checkDrain') },
    { guard: 'runObserved', actions: 'bindRun' },
    { guard: 'runNotCreated', actions: plan('createRun') },
  ],
  markWriteOutcome: { guard: 'sameRun', actions: 'markWriteOutcome' },
  drained: [
    { guard: 'wakeAfterDrain', target: 'working', actions: 'wakeAfterDrain' },
    { guard: 'lostRunDrained', target: 'stopped', actions: ['drain', 'stateSince'] },
  ],
} as const
const drain = [
  { guard: 'deletableRun', actions: deleteRun(true) },
  { guard: 'missingDrainingRun', actions: plan('checkDrain') },
] as const

export const memberMachine = setup({
  types: {
    context: {} as Context,
    input: {} as Context,
    events: {} as MemberEvent,
  },
  guards: {
    sameRun: ({ context, event }) => 'runNonce' in event && sameRun(context, event.runNonce),
    canWait: ({ context, event }) => event.type === 'wait' && canWait(context, event),
    waitReady: ({ context, event }) => event.type === 'wait' && event.ready && canWait(context, event),
    wakeOnPost: ({ context, event }) =>
      event.type === 'post' && !context.run && newAddress(context, event.post) && after(event.post.seq, context.seen),
    unassigned: ({ context }) => !context.run,
    canRetry: ({ context }) => !context.run && Boolean(context.lastOperationId),
    newReplacement: ({ context, event }) => newReplacement(context, event),
    ownReplacement: ({ context, event }) => newReplacement(context, event) && event.by === context.name,
    replaceUnassigned: ({ context, event }) => !context.run && newReplacement(context, event),
    runLost: ({ context, event }) => event.type === 'reconcile' && Boolean(runLost(context, event)),
    runObserved: ({ context, event }) =>
      event.type === 'reconcile' && Boolean(context.run && event.run && sameRun(context, event.runNonce)),
    runNotCreated: ({ context, event }) =>
      event.type === 'reconcile' &&
      Boolean(context.run && !event.run && !context.run.uid && sameRun(context, event.runNonce)),
    deletableRun: ({ context, event }) =>
      event.type === 'reconcile' &&
      Boolean(context.run && event.run && !event.run.deleting && sameRun(context, event.runNonce)),
    missingDrainingRun: ({ context, event }) =>
      event.type === 'reconcile' && Boolean(context.run && !event.run && sameRun(context, event.runNonce)),
    cleanupRequested: ({ context, event }) =>
      event.type === 'reconcile' && !context.run && !event.run && context.workspaceCleanup === 'requested',
    lostRunDrained: ({ context, event }) =>
      event.type === 'drained' &&
      sameRun(context, event.runNonce) &&
      Boolean(context.run && missingOrTerminal(event.observed, context.run)),
    replacementDrained: ({ context, event }) =>
      event.type === 'drained' && !event.observed && sameRun(context, event.runNonce),
    wakeAfterDrain: ({ context, event }) =>
      event.type === 'drained' &&
      sameRun(context, event.runNonce) &&
      Boolean(
        context.run &&
        missingOrTerminal(event.observed, context.run) &&
        after(context.addressed, context.run.activatedThrough) &&
        after(context.addressed, context.seen),
      ),
  },
  actions: {
    reserve: assign(({ context, event }) => (event.type === 'assign' ? reserve(context, event.seq, event) : {})),
    retryAssignment: assign(({ context, event }) => {
      if (event.type !== 'retry' || !context.lastOperationId) return {}
      const seq = event.seq ?? context.checkpoint?.boardSeq ?? context.addressed
      return reserve(context, seq, {
        ...event,
        // A retry MUST preserve the logical operation ID while bumping attempt generation.
        operationId: context.lastOperationId,
      })
    }),
    post: assign(({ context, event }) => (event.type === 'post' ? recordPost(context, event.post) : {})),
    postAndWake: assign(({ context, event }) =>
      event.type === 'post'
        ? {
            ...recordPost(context, event.post),
            ...reserve(context, event.post.seq, {
              at: event.post.createdAt,
              nonce: event.nonce,
              parentOperationId: context.lastOperationId,
            }),
          }
        : {},
    ),
    postAndSteer: assign(({ context, event }) => {
      if (event.type !== 'post') return {}
      const { post } = event
      return {
        ...recordPost(context, post),
        ...(event.urgent && context.run && newAddress(context, post) && after(post.seq, context.run.activatedThrough)
          ? { pendingSteer: post.seq }
          : {}),
      }
    }),
    park: assign(({ context, event }) =>
      event.type === 'wait'
        ? {
            seen: event.wait.since,
            wait: event.wait,
            stateSince: event.previousId === undefined && !context.wait ? event.at : context.stateSince,
          }
        : {},
    ),
    wake: assign(({ context, event }) =>
      event.type === 'wait'
        ? {
            seen: event.wait.since,
            wait: undefined,
            stateSince: context.wait ? event.at : context.stateSince,
          }
        : {},
    ),
    replaceAndReserve: assign(({ context, event }) =>
      event.type === 'replace'
        ? {
            ...event.profile,
            addressed: event.seq,
            ...reserve({ ...context, ...event.profile }, event.seq, {
              ...event,
              parentOperationId: context.lastOperationId,
            }),
          }
        : {},
    ),
    replaceAndDrain: assign(({ event }) =>
      event.type === 'replace'
        ? { ...event.profile, addressed: event.seq, stateSince: event.at, wait: undefined, pendingSteer: undefined }
        : {},
    ),
    kill: assign(({ context, event }) =>
      event.type === 'kill'
        ? {
            unresolved: false,
            wait: undefined,
            pendingSteer: undefined,
            workspaceCleanup:
              context.workspaceCleanup === 'deleted'
                ? 'deleted'
                : event.cleanupWorkspace || context.workspaceCleanup === 'requested'
                  ? 'requested'
                  : 'retained',
          }
        : {},
    ),
    stateSince: assign(({ event }) => ('at' in event ? { stateSince: event.at } : {})),
    bindRun: assign(({ context, event }) =>
      event.type === 'reconcile' && event.run && context.run
        ? {
            run: {
              ...context.run,
              uid: event.run.uid,
              phase: event.run.phase,
              writeOutcome: 'bound' as const,
              ...(event.inputDigest ? { inputDigest: event.inputDigest } : {}),
              ...(event.restateInvocationId ? { restateInvocationId: event.restateInvocationId } : {}),
            },
          }
        : {},
    ),
    markWriteOutcome: assign(({ context, event }) =>
      event.type === 'markWriteOutcome' && context.run && sameRun(context, event.runNonce)
        ? {
            run: {
              ...context.run,
              writeOutcome: event.writeOutcome,
              ...(event.inputDigest ? { inputDigest: event.inputDigest } : {}),
              ...(event.restateInvocationId ? { restateInvocationId: event.restateInvocationId } : {}),
            },
          }
        : {},
    ),
    drain: assign(({ context, event }) => (event.type === 'drained' ? drained(context, event, 'Stopped') : {})),
    wakeAfterDrain: assign(({ context, event }) =>
      event.type === 'drained'
        ? {
            ...drained(context, event, 'Stopped'),
            ...reserve(context, context.addressed, {
              ...event,
              parentOperationId: context.run?.operationId ?? context.lastOperationId,
            }),
          }
        : {},
    ),
    finishReplacement: assign(({ context, event }) =>
      event.type === 'drained'
        ? {
            ...drained(context, event, 'Replaced'),
            ...reserve(context, context.addressed, {
              ...event,
              parentOperationId: context.run?.operationId ?? context.lastOperationId,
            }),
          }
        : {},
    ),
    saveSession: assign(({ context, event }) =>
      event.type === 'savedSession' ? { session: sessionFor(context.run, event.session) ?? context.session } : {},
    ),
    steered: assign(({ context, event }) =>
      event.type === 'steered' && sameRun(context, event.runNonce) && context.pendingSteer === event.seq
        ? { pendingSteer: undefined }
        : {},
    ),
    // Pure XState transitions return the plan as an action descriptor. The adapter executes it under the row lock.
    plan: (_args, _plan: Plan) => {},
  },
}).createMachine({
  initial: 'stopped',
  context: ({ input }) => input,
  on: {
    kill: { target: '.killed', actions: ['kill', 'stateSince'] },
    post: { actions: 'post' },
  },
  states: {
    stopped: {
      tags: ['replaceable'],
      on: {
        assign: { guard: 'unassigned', target: 'working', actions: 'reserve' },
        retry: { guard: 'canRetry', target: 'working', actions: 'retryAssignment' },
        post: [{ guard: 'wakeOnPost', target: 'working', actions: 'postAndWake' }, { actions: 'post' }],
        replace: { guard: 'replaceUnassigned', target: 'working', actions: 'replaceAndReserve' },
      },
    },
    working: {
      tags: ['assigned', 'canSteer'],
      on: {
        ...runtime,
        post: { actions: 'postAndSteer' },
        wait: [
          { guard: 'waitReady', actions: 'wake' },
          { guard: 'canWait', target: 'waiting', actions: 'park' },
        ],
        replace: { guard: 'ownReplacement', target: 'replacing', actions: 'replaceAndDrain' },
        steered: { actions: 'steered' },
      },
    },
    waiting: {
      tags: ['assigned', 'replaceable', 'parked'],
      on: {
        ...runtime,
        wait: [
          { guard: 'waitReady', target: 'working', actions: 'wake' },
          { guard: 'canWait', actions: 'park' },
        ],
        replace: { guard: 'newReplacement', target: 'replacing', actions: 'replaceAndDrain' },
        steered: { actions: 'steered' },
      },
    },
    replacing: {
      on: {
        reconcile: drain,
        savedSession: { guard: 'sameRun', actions: 'saveSession' },
        drained: { guard: 'replacementDrained', target: 'working', actions: 'finishReplacement' },
      },
    },
    killed: {
      tags: ['inactive'],
      on: {
        kill: { actions: 'kill' },
        post: {},
        reconcile: [
          { guard: 'deletableRun', actions: deleteRun(false) },
          drain[1],
          { guard: 'cleanupRequested', actions: { type: 'plan', params: { type: 'cleanupWorkspace' } } },
        ],
        drained: { guard: 'replacementDrained', actions: 'drain' },
        workspaceDeleted: { actions: assign({ workspaceCleanup: 'deleted' }) },
      },
    },
  },
})

const drained = (
  context: Context,
  event: Extract<MemberEvent, { type: 'drained' }>,
  fallback: string,
): Partial<Context> => ({
  run: undefined,
  wait: undefined,
  pendingSteer: undefined,
  lastRunPhase: event.observed?.phase ?? fallback,
  lastOperationId: context.run?.operationId ?? context.lastOperationId,
  lastInputDigest: context.run?.inputDigest ?? context.lastInputDigest,
  checkpoint: event.checkpoint ?? context.checkpoint,
  session: sessionFor(context.run, event.session) ?? context.session,
})

// The board's existing JSON shape stays the persistence and API boundary, not a second lifecycle.
const snapshotOf = ({ state, replace, ...context }: Member) =>
  memberMachine.resolveState({ value: state === 'stopped' && replace ? 'replacing' : state, context })

export const advanceMember = (member: Member, event: MemberEvent): Plan | undefined => {
  const [next, actions] = transition(memberMachine, snapshotOf(member), event)
  Object.assign(member, next.context, {
    state: next.matches('replacing') ? 'stopped' : next.value,
    replace: next.matches('replacing') || undefined,
  })
  return actions.find((action) => action.type === 'plan')?.params as Plan | undefined
}

export const reservation = (at = new Date().toISOString()): Reservation => ({ at, nonce: crypto.randomUUID() })

export const isAssigned = (member: Member) => snapshotOf(member).hasTag('assigned')

export const canReplaceMember = (member: Member, by: string) => {
  const snapshot = snapshotOf(member)
  return snapshot.hasTag('replaceable') || (snapshot.matches('working') && member.name === by)
}

const running = (member: Member) =>
  snapshotOf(member).hasTag('canSteer') && member.run?.phase === 'Running' ? member.run : undefined

export const pendingSteering = (member: Member) => {
  const run = running(member)
  return run && member.pendingSteer ? { run, seq: member.pendingSteer } : undefined
}

export const stallCandidate = (member: Member, staleMs: number, now: number) => {
  const snapshot = snapshotOf(member)
  if (snapshot.hasTag('inactive')) return 'excluded'
  if (now - Date.parse(member.stateSince) < staleMs) return 'fresh'
  if (snapshot.hasTag('parked')) return 'parked'
  return running(member) ? 'inspect' : 'inactive'
}
