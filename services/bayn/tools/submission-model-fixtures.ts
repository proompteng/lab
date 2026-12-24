import { Result } from 'effect'
import type { EventFrom } from 'xstate'

import { type Account } from '@/src/broker/alpaca/model'
import { contractAccountStatusToAlpaca } from '@/src/broker/alpaca/wire-adapters'
import { MutationOperation } from '@/src/broker/alpaca-mutations/model'
import type { brokerConnectionMachine } from '@/src/broker/connection'
import { AccountStatus, Authority, KillState } from '@/src/execution/contracts'
import { strategyProtocolCutoverRestrictionReason } from '@/src/execution/mandate'
import { mutationIdResult } from '@/src/execution/mutations/decisions'
import { MutationEventType, type MutationAuthoritySnapshot, type MutationEvent } from '@/src/execution/mutations/model'

export const hash = (digit: string): string => digit.repeat(64)
export const at = '2026-09-04T15:00:00.000Z'
export const account: Account = {
  id: 'state-model-account',
  status: contractAccountStatusToAlpaca(AccountStatus.Active),
  currency: 'USD',
  cashMicros: '1000000000',
  equityMicros: '1000000000',
  lastEquityMicros: '1000000000',
  buyingPowerMicros: '1000000000',
  accountBlocked: false,
  tradingBlocked: false,
  tradeSuspendedByUser: false,
  cryptoStatus: null,
  cryptoFeeTier: null,
  cashReportingQuantumMicros: '1',
  nonMarginableBuyingPowerMicros: null,
  observedAt: at,
}
const probe = (observation: EventFrom<typeof brokerConnectionMachine>['observation']) =>
  ({ type: 'PROBE', expectedAccountId: account.id, observation }) as const
export const brokerProbes = [
  probe({ _tag: 'Available', value: { accountId: account.id, permissionError: null } }),
  probe({ _tag: 'Unavailable', error: 'disconnected' }),
  probe({ _tag: 'Available', value: { accountId: 'foreign-account', permissionError: null } }),
  probe({ _tag: 'Available', value: { accountId: account.id, permissionError: 'permission denied' } }),
  probe({
    _tag: 'Available',
    value: { accountId: account.id, permissionError: null, cashFeesPendingError: 'cash fees pending' },
  }),
] as const

export const activeAuthority: MutationAuthoritySnapshot = {
  maximum: Authority.Execution,
  effective: Authority.Execution,
  killState: KillState.Clear,
  generationHash: hash('1'),
  generationMaximum: Authority.Execution,
  generationAccountId: account.id,
}
export const mutationAuthorities = [
  activeAuthority,
  { ...activeAuthority, maximum: Authority.Observe },
  { ...activeAuthority, effective: Authority.Observe },
  { ...activeAuthority, effective: Authority.Observe, killState: KillState.Active, reason: 'operator hold' },
  {
    ...activeAuthority,
    effective: Authority.Observe,
    killState: KillState.Active,
    reason: strategyProtocolCutoverRestrictionReason,
  },
  { ...activeAuthority, generationMaximum: Authority.Observe },
] as const satisfies readonly MutationAuthoritySnapshot[]

export const mutationEvent = (
  operation: MutationOperation,
  eventType: MutationEventType,
  identified = eventType === MutationEventType.SubmitAccepted || eventType === MutationEventType.RecoveryFound,
): MutationEvent => ({
  schemaVersion: 'bayn.paper-mutation-event.v1',
  eventId: hash('e'),
  intentId: hash('a'),
  mutationId: Result.getOrThrow(mutationIdResult(hash('a'), operation)),
  sequence: 1,
  operation,
  eventType,
  requestHash: hash('b'),
  consistencyDelayMs: 1_000,
  occurredAt: at,
  ...(identified ? { brokerOrderId: 'broker-order' } : {}),
})
