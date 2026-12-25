import { Data, Effect, Ref, Result } from 'effect'
import { assign, getNextSnapshot, initialTransition, setup, type SnapshotFrom } from 'xstate'

import { ReconciliationStatus } from './contracts'
import { reconciledOpenProtectionOrders } from './reconciled-protection-orders'
import type { Order } from '../broker/alpaca/model'
import type { ReconciliationPassResult } from '../reconciler'
import { parseUtcMillis } from '../time'

export interface BrokerStateVersion {
  readonly reconciliationId: string
  readonly reconciledAt: string
  readonly authorityGenerationHash: string
  readonly authorityVersion: number
}

export interface CachedBrokerState {
  readonly openOrders: readonly Order[]
  readonly version: BrokerStateVersion
  readonly state: ReconciliationPassResult['brokerState']
}

export class BrokerStateCacheFailure extends Data.TaggedError('BrokerStateCacheUnavailable')<{
  readonly reason: 'empty' | 'consumed' | 'inexact' | 'account' | 'authority' | 'pending-orders' | 'stale'
}> {}

export interface BrokerStateCache {
  readonly record: (result: ReconciliationPassResult) => Effect.Effect<void>
  readonly invalidate: Effect.Effect<void>
  readonly take: (observedAt: string, maximumAgeMs: number) => Effect.Effect<CachedBrokerState, BrokerStateCacheFailure>
}

type Cut = Pick<BrokerStateVersion, 'reconciledAt' | 'reconciliationId'>
type UnavailableReason = BrokerStateCacheFailure['reason']
type CacheEvidence =
  | { readonly cached: CachedBrokerState }
  | { readonly through: Cut | undefined; readonly reason: UnavailableReason }
type CacheContext = { readonly evidence: CacheEvidence }
type RecordEvent =
  | { readonly type: 'RECONCILED'; readonly cached: CachedBrokerState }
  | { readonly type: 'REJECTED'; readonly cut?: Cut; readonly reason: UnavailableReason }
type CacheEvent =
  | RecordEvent
  | { readonly type: 'INVALIDATE' }
  | { readonly type: 'TAKE'; readonly observedAt: string; readonly maximumAgeMs: number }

const watermark = (evidence: CacheEvidence): Cut | undefined =>
  'cached' in evidence ? evidence.cached.version : evidence.through

/** Match the durable ordering in verifyBrokerStateVersion, including ties within one millisecond. */
const newer = (candidate: Cut, previous: Cut | undefined): boolean =>
  previous === undefined ||
  candidate.reconciledAt > previous.reconciledAt ||
  (candidate.reconciledAt === previous.reconciledAt && candidate.reconciliationId > previous.reconciliationId)

const recordEvent = (
  result: ReconciliationPassResult,
  accountId: string,
  authorityGenerationHash: string,
): RecordEvent => {
  const reconciliation = result.report.reconciliation
  if (reconciliation.accountId !== accountId || result.brokerState.account.accountId !== accountId)
    return { type: 'REJECTED', reason: 'account' }
  const { reconciliationId, reconciledAt } = reconciliation
  if (parseUtcMillis(reconciledAt) === undefined) return { type: 'REJECTED', reason: 'inexact' }
  const cut = { reconciliationId, reconciledAt }
  if (
    result.brokerState.reconciliation.reconciliationId !== reconciliationId ||
    reconciliation.status !== ReconciliationStatus.Exact ||
    !result.report.metrics.accountingExact ||
    result.riskContext.unknownMutationCount !== 0 ||
    reconciliation.expectedHash !== reconciliation.observedHash ||
    reconciliation.discrepancies.length !== 0
  )
    return { type: 'REJECTED', cut, reason: 'inexact' }
  const authority = result.riskContext.authority
  if (authority === null || authority.generationHash !== authorityGenerationHash)
    return { type: 'REJECTED', cut, reason: 'authority' }
  const openOrders = reconciledOpenProtectionOrders(result)
  if (openOrders === null) return { type: 'REJECTED', cut, reason: 'pending-orders' }
  return {
    type: 'RECONCILED',
    cached: {
      openOrders,
      version: { ...cut, authorityGenerationHash, authorityVersion: authority.version },
      state: result.brokerState,
    },
  }
}

const fresh = (cached: CachedBrokerState, observedAt: string, maximumAgeMs: number): boolean => {
  const now = parseUtcMillis(observedAt)
  return (
    now !== undefined &&
    Number.isFinite(maximumAgeMs) &&
    maximumAgeMs > 0 &&
    [
      cached.version.reconciledAt,
      cached.state.account.observedAt,
      cached.state.positionsObservedAt,
      cached.state.ordersObservedAt,
      ...cached.state.positions.map((position) => position.observedAt),
    ].every((at) => {
      const atMs = parseUtcMillis(at)
      if (atMs === undefined) return false
      const age = now - atMs
      return age >= 0 && age < maximumAgeMs
    })
  )
}

export const brokerStateCacheMachine = setup({
  types: { context: {} as CacheContext, events: {} as CacheEvent },
  guards: {
    newerCut: ({ context, event }) =>
      event.type === 'RECONCILED' && newer(event.cached.version, watermark(context.evidence)),
    fresh: ({ context: { evidence }, event }) =>
      event.type === 'TAKE' && 'cached' in evidence && fresh(evidence.cached, event.observedAt, event.maximumAgeMs),
  },
  actions: {
    record: assign({
      evidence: ({ context, event }) => (event.type === 'RECONCILED' ? { cached: event.cached } : context.evidence),
    }),
    reject: assign({
      evidence: ({ context, event }) => {
        if (event.type !== 'REJECTED') return context.evidence
        const through = watermark(context.evidence)
        return {
          through: event.cut !== undefined && newer(event.cut, through) ? event.cut : through,
          reason: event.reason,
        }
      },
    }),
    consume: assign({ evidence: ({ context }) => ({ through: watermark(context.evidence), reason: 'consumed' }) }),
    expire: assign({ evidence: ({ context }) => ({ through: watermark(context.evidence), reason: 'stale' }) }),
  },
}).createMachine({
  id: 'brokerStateCache',
  context: { evidence: { through: undefined, reason: 'empty' } },
  initial: 'Unreconciled',
  on: {
    RECONCILED: { guard: 'newerCut', target: '.Reconciled', actions: 'record' },
    REJECTED: { target: '.Unreconciled', actions: 'reject' },
    INVALIDATE: { target: '.Consumed', actions: 'consume' },
  },
  states: {
    Unreconciled: {},
    Reconciled: {
      on: {
        TAKE: [
          { guard: 'fresh', target: 'Consumed', actions: 'consume' },
          { target: 'Unreconciled', actions: 'expire' },
        ],
      },
    },
    Consumed: {},
  },
})

export const makeBrokerStateCache = (accountId: string, authorityGenerationHash: string): BrokerStateCache => {
  const snapshot = Ref.makeUnsafe(initialTransition(brokerStateCacheMachine)[0])
  const send = (event: CacheEvent) =>
    Ref.update(snapshot, (current) => getNextSnapshot(brokerStateCacheMachine, current, event))
  return {
    record: (result) => Effect.suspend(() => send(recordEvent(result, accountId, authorityGenerationHash))),
    invalidate: send({ type: 'INVALIDATE' }),
    take: (observedAt, maximumAgeMs) =>
      Ref.modify<
        SnapshotFrom<typeof brokerStateCacheMachine>,
        Result.Result<CachedBrokerState, BrokerStateCacheFailure>
      >(snapshot, (previous) => {
        const next = getNextSnapshot(brokerStateCacheMachine, previous, { type: 'TAKE', observedAt, maximumAgeMs })
        const priorEvidence = previous.context.evidence
        const evidence = next.context.evidence
        if ('cached' in priorEvidence && next.matches('Consumed')) return [Result.succeed(priorEvidence.cached), next]
        if ('reason' in evidence) return [Result.fail(new BrokerStateCacheFailure({ reason: evidence.reason })), next]
        throw new Error('TAKE did not retire cached broker evidence')
      }).pipe(Effect.flatMap(Effect.fromResult)),
  }
}
