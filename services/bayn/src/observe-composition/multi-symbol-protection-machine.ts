import { assign, getNextSnapshot, initialTransition, setup } from 'xstate'

import { type Order as BrokerOrder } from '../broker/alpaca/model'
import {
  alpacaOrderStatusToContract,
  alpacaOrderTypeToContract,
  isAlpacaActiveRawOrderStatus,
  isAlpacaHeldOrderStatus,
  isAlpacaPendingCancelOrderStatus,
  isAlpacaPendingReplaceOrderStatus,
} from '../broker/alpaca/wire-adapters'
import { OrderStatus, OrderType, type Order } from '../execution/contracts'
import { JevExitReason, type JevExitTarget } from '../jev/exit'
import type { CycleWaitReason } from '../cycle/runner/readiness'
import { compareCodePoint } from '../compare'

export type BracketLegState =
  | 'ParentUnfilled'
  | 'WorkingPair'
  | 'HeldPair'
  | 'PendingCancel'
  | 'PendingReplace'
  | 'OrphanLeg'
  | 'Settled'

export interface BracketLegObservation {
  readonly openLegCount: number
  readonly hasOpenStop: boolean
  readonly hasOpenProfit: boolean
  readonly parentNotFilled: boolean
  readonly hasRawOpenLegs: boolean
  readonly rawProfitHeld: boolean
  readonly rawAllOpenLegsHeld: boolean
  readonly rawLegPendingCancel: boolean
  readonly rawLegPendingReplace: boolean
  readonly rawLegNonActivePending: boolean
  readonly normalizedProfitPending: boolean
}

type BracketLegEvent = {
  readonly type: 'CLASSIFY'
  readonly facts: BracketLegObservation
}

export const observeBracketLegEvidence = (input: {
  readonly open: readonly Order[]
  readonly ownerIntentId: string
  readonly bracketParent: Order | undefined
  readonly rawParent: BrokerOrder | undefined
}): BracketLegObservation => {
  const { open, ownerIntentId, bracketParent, rawParent } = input
  const openIds = new Set(open.map((order) => order.brokerOrderId))
  const rawOpenLegs = (rawParent?.legs ?? []).filter((leg) => openIds.has(leg.brokerOrderId))
  const rawProfit = rawOpenLegs.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.Limit)
  const rawStop = rawOpenLegs.find((leg) => alpacaOrderTypeToContract(leg.orderType) === OrderType.StopLimit)
  const openProfit = open.find((order) => order.intentId === ownerIntentId && order.orderType === OrderType.Limit)
  const openStop = open.find((order) => order.intentId === ownerIntentId && order.orderType === OrderType.StopLimit)
  const parentNotFilled =
    (bracketParent !== undefined && bracketParent.status !== OrderStatus.Filled) ||
    (rawParent !== undefined && alpacaOrderStatusToContract(rawParent.status) !== OrderStatus.Filled)
  const hasRawOpenLegs = rawParent !== undefined && rawOpenLegs.length === open.length
  const rawProfitHeld = rawProfit !== undefined && isAlpacaHeldOrderStatus(rawProfit.status)
  const rawAllOpenLegsHeld = hasRawOpenLegs && rawOpenLegs.every((leg) => isAlpacaHeldOrderStatus(leg.status))
  const rawLegPendingCancel = rawOpenLegs.some((leg) => isAlpacaPendingCancelOrderStatus(leg.status))
  const rawLegPendingReplace = rawOpenLegs.some((leg) => isAlpacaPendingReplaceOrderStatus(leg.status))
  const rawProfitNonActivePending =
    rawProfit !== undefined && !rawProfitHeld && !isAlpacaActiveRawOrderStatus(rawProfit.status)
  const rawStopNonActivePending =
    rawStop !== undefined && !isAlpacaHeldOrderStatus(rawStop.status) && !isAlpacaActiveRawOrderStatus(rawStop.status)
  return {
    openLegCount: open.length,
    hasOpenStop: openStop !== undefined,
    hasOpenProfit: openProfit !== undefined,
    parentNotFilled,
    hasRawOpenLegs,
    rawProfitHeld,
    rawAllOpenLegsHeld,
    rawLegPendingCancel,
    rawLegPendingReplace,
    rawLegNonActivePending: rawProfitNonActivePending || rawStopNonActivePending,
    normalizedProfitPending: openProfit?.status === OrderStatus.Pending,
  }
}

export const bracketLegStateMachine = setup({
  types: { events: {} as BracketLegEvent },
  guards: {
    noOpenLegs: ({ event }) => event.facts.openLegCount === 0,
    heldPair: ({ event }) =>
      event.facts.rawProfitHeld || (event.facts.parentNotFilled && event.facts.rawAllOpenLegsHeld),
    parentUnfilled: ({ event }) => event.facts.parentNotFilled,
    pendingCancel: ({ event }) => event.facts.rawLegPendingCancel,
    pendingReplace: ({ event }) =>
      event.facts.rawLegPendingReplace ||
      event.facts.rawLegNonActivePending ||
      (!event.facts.hasRawOpenLegs && event.facts.normalizedProfitPending),
    orphanLeg: ({ event }) => !event.facts.hasOpenStop || !event.facts.hasOpenProfit,
  },
}).createMachine({
  id: 'bracketLegState',
  initial: 'Inspect',
  states: {
    Inspect: {
      on: {
        CLASSIFY: [
          { guard: 'noOpenLegs', target: 'Settled' },
          { guard: 'heldPair', target: 'HeldPair' },
          { guard: 'parentUnfilled', target: 'ParentUnfilled' },
          { guard: 'pendingCancel', target: 'PendingCancel' },
          { guard: 'pendingReplace', target: 'PendingReplace' },
          { guard: 'orphanLeg', target: 'OrphanLeg' },
          { target: 'WorkingPair' },
        ],
      },
    },
    Settled: { type: 'final' },
    HeldPair: { type: 'final' },
    ParentUnfilled: { type: 'final' },
    PendingCancel: { type: 'final' },
    PendingReplace: { type: 'final' },
    OrphanLeg: { type: 'final' },
    WorkingPair: { type: 'final' },
  },
})

export const classifyBracketLegState = (facts: BracketLegObservation): BracketLegState => {
  const next = getNextSnapshot(bracketLegStateMachine, initialTransition(bracketLegStateMachine)[0], {
    type: 'CLASSIFY',
    facts,
  })
  switch (next.value) {
    case 'ParentUnfilled':
    case 'WorkingPair':
    case 'HeldPair':
    case 'PendingCancel':
    case 'PendingReplace':
    case 'OrphanLeg':
    case 'Settled':
      return next.value
    default:
      return 'OrphanLeg'
  }
}

export type ApprovedProtectionDisposition =
  | { readonly _tag: 'Submit' }
  | { readonly _tag: 'WaitRecoveryOnly' }
  | {
      readonly _tag: 'Skip'
      readonly reason: 'close-due' | 'decision-expired' | 'close-window-expired'
    }

export const classifyApprovedProtectionIntent = (input: {
  readonly closeDue: boolean
  readonly observedAt: string
  readonly closeExpiresAt: string
  readonly decisionExpiresAt: string | undefined
  readonly recoveryOnly: boolean
}): ApprovedProtectionDisposition => {
  if (input.closeDue) return { _tag: 'Skip', reason: 'close-due' }
  if (input.decisionExpiresAt !== undefined && input.observedAt >= input.decisionExpiresAt) {
    return { _tag: 'Skip', reason: 'decision-expired' }
  }
  if (input.observedAt >= input.closeExpiresAt) {
    return { _tag: 'Skip', reason: 'close-window-expired' }
  }
  if (input.recoveryOnly) return { _tag: 'WaitRecoveryOnly' }
  return { _tag: 'Submit' }
}

export const liquidationReasonUrgency = (reason: JevExitReason | undefined): number => {
  switch (reason) {
    case JevExitReason.ProtectiveStop:
      return 0
    case JevExitReason.ProtectionReleased:
      return 1
    case JevExitReason.MaximumHold:
      return 2
    case JevExitReason.OppositeBandExit:
      return 3
    case JevExitReason.RegimeFlipExit:
      return 4
    case JevExitReason.ProfitTarget:
      return 5
    case JevExitReason.XenonPhaseClose:
    case JevExitReason.XenonUnmatchedOpening:
      return 6
    case JevExitReason.XenonRebalance:
      return 7
    case undefined:
      return 8
  }
}

export const waitReasonSubRank = (waitReason: CycleWaitReason): number => (waitReason === 'JEV_POSITION_HELD' ? 1 : 0)

export interface ProtectionCandidateDescriptor {
  readonly id: string
  readonly symbol: string
  readonly subRank: number
  readonly liquidationUrgency?: number
  readonly deadlineAt?: string
  readonly hasExitTarget?: boolean
  readonly liquidationRequired?: boolean
}

export type ProtectionCoordinatorPriority =
  | 'RECOVER_MUTATION'
  | 'CANCEL_WORKING'
  | 'LIQUIDATE'
  | 'ARM_OR_CANCEL_PROTECTION'
  | 'WAIT'

export type MultiSymbolProtectionEvent =
  | { readonly type: 'RECOVER_MUTATION'; readonly candidate: ProtectionCandidateDescriptor }
  | { readonly type: 'CANCEL_WORKING'; readonly candidate: ProtectionCandidateDescriptor }
  | { readonly type: 'LIQUIDATE'; readonly candidate: ProtectionCandidateDescriptor }
  | { readonly type: 'ARM_OR_CANCEL_PROTECTION'; readonly candidate: ProtectionCandidateDescriptor }
  | { readonly type: 'WAIT'; readonly candidate: ProtectionCandidateDescriptor }
  | { readonly type: 'FINALIZE' }

interface MultiSymbolProtectionContext {
  readonly selected: ProtectionCandidateDescriptor | undefined
  readonly earliestWaitWake: { readonly id: string; readonly deadlineAt: string } | undefined
  readonly anyLiquidationRequired: boolean
}

export const prefersCandidateLiquidation = (
  incumbent: ProtectionCandidateDescriptor | undefined,
  candidate: ProtectionCandidateDescriptor,
): boolean => {
  if (incumbent === undefined) return true
  const candidateHasTarget = candidate.hasExitTarget === true
  const incumbentHasTarget = incumbent.hasExitTarget === true
  if (candidateHasTarget !== incumbentHasTarget) return candidateHasTarget
  const candidateUrgency = candidate.liquidationUrgency ?? 8
  const incumbentUrgency = incumbent.liquidationUrgency ?? 8
  if (candidateUrgency !== incumbentUrgency) return candidateUrgency < incumbentUrgency
  if (candidate.deadlineAt !== incumbent.deadlineAt) {
    if (candidate.deadlineAt === undefined) return false
    if (incumbent.deadlineAt === undefined) return true
    return candidate.deadlineAt < incumbent.deadlineAt
  }
  return compareCodePoint(candidate.symbol, incumbent.symbol) < 0
}

export const prefersCandidateWait = (
  incumbent: ProtectionCandidateDescriptor | undefined,
  candidate: ProtectionCandidateDescriptor,
): boolean => {
  if (incumbent === undefined) return true
  if (candidate.subRank !== incumbent.subRank) return candidate.subRank < incumbent.subRank
  if (candidate.deadlineAt === undefined) return false
  if (incumbent.deadlineAt === undefined) return true
  return candidate.deadlineAt < incumbent.deadlineAt
}

const isEarlierWake = (
  current: MultiSymbolProtectionContext['earliestWaitWake'],
  candidate: ProtectionCandidateDescriptor,
): boolean => candidate.deadlineAt !== undefined && (current === undefined || candidate.deadlineAt < current.deadlineAt)

const prefersCandidateProtection = (
  incumbent: ProtectionCandidateDescriptor | undefined,
  candidate: ProtectionCandidateDescriptor,
): boolean => incumbent === undefined || candidate.subRank < incumbent.subRank

export const multiSymbolProtectionCoordinatorMachine = setup({
  types: {
    context: {} as MultiSymbolProtectionContext,
    events: {} as MultiSymbolProtectionEvent,
  },
  guards: {
    prefersCandidateLiquidation: ({ context, event }) =>
      event.type === 'LIQUIDATE' && prefersCandidateLiquidation(context.selected, event.candidate),
    addsLiquidationRequired: ({ context, event }) =>
      event.type === 'LIQUIDATE' && event.candidate.liquidationRequired === true && !context.anyLiquidationRequired,
    prefersCandidateProtection: ({ context, event }) =>
      event.type === 'ARM_OR_CANCEL_PROTECTION' && prefersCandidateProtection(context.selected, event.candidate),
    prefersCandidateWait: ({ context, event }) =>
      event.type === 'WAIT' && prefersCandidateWait(context.selected, event.candidate),
    earlierWaitWake: ({ context, event }) =>
      event.type === 'WAIT' && isEarlierWake(context.earliestWaitWake, event.candidate),
  },
  actions: {
    selectCandidate: assign(({ context, event }) => {
      if (event.type === 'FINALIZE') return context
      return {
        ...context,
        selected: event.candidate,
      }
    }),
    selectLiquidate: assign(({ context, event }) => {
      if (event.type !== 'LIQUIDATE') return context
      return {
        ...context,
        selected: event.candidate,
        anyLiquidationRequired: context.anyLiquidationRequired || event.candidate.liquidationRequired === true,
      }
    }),
    markLiquidationRequired: assign(({ context }) => ({
      ...context,
      anyLiquidationRequired: true,
    })),
    selectWait: assign(({ context, event }) => {
      if (event.type !== 'WAIT') return context
      return {
        ...context,
        selected: event.candidate,
        earliestWaitWake: isEarlierWake(context.earliestWaitWake, event.candidate)
          ? { id: event.candidate.id, deadlineAt: event.candidate.deadlineAt! }
          : context.earliestWaitWake,
      }
    }),
    recordWaitWake: assign(({ context, event }) => {
      if (event.type !== 'WAIT' || event.candidate.deadlineAt === undefined) return context
      return {
        ...context,
        earliestWaitWake: { id: event.candidate.id, deadlineAt: event.candidate.deadlineAt },
      }
    }),
  },
}).createMachine({
  id: 'multiSymbolProtectionCoordinator',
  context: {
    selected: undefined,
    earliestWaitWake: undefined,
    anyLiquidationRequired: false,
  },
  initial: 'Idle',
  states: {
    Idle: {
      on: {
        RECOVER_MUTATION: { target: 'RecoverMutation', actions: 'selectCandidate' },
        CANCEL_WORKING: { target: 'CancelWorking', actions: 'selectCandidate' },
        LIQUIDATE: { target: 'Liquidate', actions: 'selectLiquidate' },
        ARM_OR_CANCEL_PROTECTION: { target: 'ArmOrCancelProtection', actions: 'selectCandidate' },
        WAIT: { target: 'Wait', actions: 'selectWait' },
        FINALIZE: 'Complete',
      },
    },
    Wait: {
      on: {
        RECOVER_MUTATION: { target: 'RecoverMutation', actions: 'selectCandidate' },
        CANCEL_WORKING: { target: 'CancelWorking', actions: 'selectCandidate' },
        LIQUIDATE: { target: 'Liquidate', actions: 'selectLiquidate' },
        ARM_OR_CANCEL_PROTECTION: { target: 'ArmOrCancelProtection', actions: 'selectCandidate' },
        WAIT: [
          { guard: 'prefersCandidateWait', target: 'Wait', actions: 'selectWait' },
          { guard: 'earlierWaitWake', target: 'Wait', actions: 'recordWaitWake' },
        ],
        FINALIZE: 'WaitSelected',
      },
    },
    ArmOrCancelProtection: {
      on: {
        RECOVER_MUTATION: { target: 'RecoverMutation', actions: 'selectCandidate' },
        CANCEL_WORKING: { target: 'CancelWorking', actions: 'selectCandidate' },
        LIQUIDATE: { target: 'Liquidate', actions: 'selectLiquidate' },
        ARM_OR_CANCEL_PROTECTION: {
          guard: 'prefersCandidateProtection',
          target: 'ArmOrCancelProtection',
          actions: 'selectCandidate',
        },
        FINALIZE: 'ProtectionSelected',
      },
    },
    Liquidate: {
      on: {
        RECOVER_MUTATION: { target: 'RecoverMutation', actions: 'selectCandidate' },
        CANCEL_WORKING: { target: 'CancelWorking', actions: 'selectCandidate' },
        LIQUIDATE: [
          { guard: 'prefersCandidateLiquidation', target: 'Liquidate', actions: 'selectLiquidate' },
          { guard: 'addsLiquidationRequired', target: 'Liquidate', actions: 'markLiquidationRequired' },
        ],
        FINALIZE: 'LiquidateSelected',
      },
    },
    CancelWorking: {
      on: {
        RECOVER_MUTATION: { target: 'RecoverMutation', actions: 'selectCandidate' },
        FINALIZE: 'CancelWorkingSelected',
      },
    },
    RecoverMutation: {
      on: {
        FINALIZE: 'RecoverMutationSelected',
      },
    },
    RecoverMutationSelected: { type: 'final' },
    CancelWorkingSelected: { type: 'final' },
    LiquidateSelected: { type: 'final' },
    ProtectionSelected: { type: 'final' },
    WaitSelected: { type: 'final' },
    Complete: { type: 'final' },
  },
})

export interface ProtectionCoordinatorEnvelope<T> {
  readonly priority: ProtectionCoordinatorPriority
  readonly descriptor: ProtectionCandidateDescriptor
  readonly payload: T
}

export type MultiSymbolProtectionResolution<T> =
  | { readonly _tag: 'Complete' }
  | {
      readonly _tag: 'Selected'
      readonly state:
        | 'RecoverMutationSelected'
        | 'CancelWorkingSelected'
        | 'LiquidateSelected'
        | 'ProtectionSelected'
        | 'WaitSelected'
      readonly winner: T
      readonly earliestWaitWakePayload?: T
      readonly anyLiquidationRequired: boolean
    }

export const coordinateMultiSymbolProtection = <T>(
  envelopes: readonly ProtectionCoordinatorEnvelope<T>[],
): MultiSymbolProtectionResolution<T> => {
  let snapshot = initialTransition(multiSymbolProtectionCoordinatorMachine)[0]
  const byId = new Map<string, T>()
  for (const envelope of envelopes) {
    byId.set(envelope.descriptor.id, envelope.payload)
    snapshot = getNextSnapshot(multiSymbolProtectionCoordinatorMachine, snapshot, {
      type: envelope.priority,
      candidate: envelope.descriptor,
    })
  }
  const finalSnapshot = getNextSnapshot(multiSymbolProtectionCoordinatorMachine, snapshot, { type: 'FINALIZE' })
  if (finalSnapshot.matches('Complete')) return { _tag: 'Complete' }
  const selectedId = finalSnapshot.context.selected?.id
  const winner = selectedId === undefined ? undefined : byId.get(selectedId)
  if (winner === undefined) return { _tag: 'Complete' }
  const wakeId = finalSnapshot.context.earliestWaitWake?.id
  const earliestWaitWakePayload = wakeId === undefined ? undefined : byId.get(wakeId)
  const state = finalSnapshot.value
  if (
    state !== 'RecoverMutationSelected' &&
    state !== 'CancelWorkingSelected' &&
    state !== 'LiquidateSelected' &&
    state !== 'ProtectionSelected' &&
    state !== 'WaitSelected'
  ) {
    return { _tag: 'Complete' }
  }
  return {
    _tag: 'Selected',
    state,
    winner,
    ...(earliestWaitWakePayload === undefined ? {} : { earliestWaitWakePayload }),
    anyLiquidationRequired: finalSnapshot.context.anyLiquidationRequired,
  }
}

export const liquidationDescriptor = (input: {
  readonly id: string
  readonly symbol: string
  readonly exitTarget?: JevExitTarget
  readonly liquidationRequired?: boolean
}): ProtectionCandidateDescriptor => ({
  id: input.id,
  symbol: input.symbol,
  subRank: 0,
  liquidationUrgency: liquidationReasonUrgency(input.exitTarget?.reason),
  ...(input.exitTarget === undefined ? {} : { deadlineAt: input.exitTarget.observedAt, hasExitTarget: true }),
  ...(input.liquidationRequired === true ? { liquidationRequired: true } : {}),
})
