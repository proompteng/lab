import type { Effect } from 'effect'

import type {
  Account,
  AccountConfigurationObservation,
  AssetObservation,
  Order,
  Position,
} from '../../broker/alpaca/model'
import type { BrokerMutationShape } from '../../broker/alpaca-mutations/model'
import type { InstrumentError } from '../../instruments'
import type { SessionDrawdown } from '../../risk/account-protection'
import type { FundedF1PairRejection } from '../../strategy/xenon-intraday-core/opening-pair-economics'
import type { Policy } from '../../risk'
import type {
  ExecutionAuthorityConstructionFailure,
  ExecutionCapitalLimits,
  GrantedCapitalAuthority,
  MutationExecutionAuthority,
  PersistedCapitalGrant,
} from '../authority'
import type { AccountStatus, Intent, OrderSide as IntentOrderSide } from '../contracts'

export type PersistedGrantExecutionAuthority = MutationExecutionAuthority & {
  readonly capitalAuthority: GrantedCapitalAuthority & { readonly persistedGrant: PersistedCapitalGrant }
}

export type IntentAuthorityBindingFailure =
  | {
      readonly _tag: 'IntentAccountMismatch'
      readonly expected: string
      readonly observed: string
    }
  | {
      readonly _tag: 'IntentStrategyMismatch'
      readonly expected: string
      readonly observed: string
    }
  | {
      readonly _tag: 'IntentAuthorityGenerationMismatch'
      readonly expected: string
      readonly observed: string
    }

export type ExecutionCapitalLimitFailure =
  | IntentAuthorityBindingFailure
  | {
      readonly _tag: 'BrokerStateObservationInvalid'
      readonly observedAt: string
    }
  | {
      readonly _tag: 'BrokerStateObservationInFuture'
      readonly observedAt: string
      readonly evaluatedAt: string
    }
  | {
      readonly _tag: 'BrokerStateStale'
      readonly oldestObservedAt: string
      readonly evaluatedAt: string
      readonly maxAgeMs: number
    }
  | {
      readonly _tag: 'BrokerAccountMismatch'
      readonly expected: string
      readonly observed: string
    }
  | {
      readonly _tag: 'BrokerAccountUnavailable'
      readonly status: AccountStatus
      readonly accountBlocked: boolean
      readonly tradingBlocked: boolean
      readonly tradeSuspendedByUser: boolean
    }
  | {
      readonly _tag: 'BrokerPositionAccountMismatch'
      readonly expected: string
      readonly observed: string
      readonly symbol: string
    }
  | {
      readonly _tag: 'BrokerOrderAccountMismatch'
      readonly expected: string
      readonly observed: string
      readonly brokerOrderId: string
    }
  | {
      readonly _tag: 'OpenOrderNotionalUnavailable'
      readonly brokerOrderId: string
      readonly symbol: string
    }
  | {
      readonly _tag: 'OpenOrderMarketPriceUnbounded'
      readonly brokerOrderId: string
      readonly symbol: string
    }
  | {
      readonly _tag: 'OpenOrderQuantityUnavailable'
      readonly brokerOrderId: string
      readonly symbol: string
    }
  | {
      readonly _tag: 'OpenOrderQuantityInvalid'
      readonly brokerOrderId: string
      readonly symbol: string
      readonly quantityAtoms: string
      readonly filledQuantityAtoms: string
    }
  | {
      readonly _tag: 'OrderNotionalLimitExceeded'
      readonly limitMicros: string
      readonly proposedMicros: string
    }
  | {
      readonly _tag: 'BuyingPowerExceeded'
      readonly availableMicros: string
      readonly proposedMicros: string
    }
  | {
      readonly _tag: 'PositionNotionalLimitExceeded'
      readonly symbol: string
      readonly limitMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'GrossNotionalLimitExceeded'
      readonly limitMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'NetExposureLimitExceeded'
      readonly limitMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'DailyTradedNotionalLimitExceeded'
      readonly limitMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'DailyLossLimitExceeded'
      readonly limitMicros: string
      readonly observedMicros: string
    }
  | {
      readonly _tag: 'DrawdownLimitExceeded'
      readonly limitMicros: string
      readonly observedMicros: string
    }
  | {
      readonly _tag: 'SessionDrawdownHalted'
      readonly limitBps: number
      readonly observedBpsFloor: number | null
    }
  | {
      readonly _tag: 'EntryProtectionUnverified'
      readonly symbol: string
    }
  | {
      readonly _tag: 'ProjectedEntryRiskExceeded'
      readonly budget: 'order' | 'session' | 'open' | 'daily' | 'drawdown'
      readonly remainingMicros: string
      readonly projectedMicros: string
    }
  | {
      readonly _tag: 'F1HedgeExposureReversal'
      readonly symbol: string
      readonly reason: FundedF1PairRejection
      readonly hedgeNotionalMicros: string
      readonly hedgeExposureNotionalMicros: string
      readonly heldDirExposureMicros: string
    }
  | {
      readonly _tag: 'OpenOrderLimitExceeded'
      readonly limit: number
      readonly observed: number
    }
  | {
      readonly _tag: 'BrokerPositionSnapshotChanged'
      readonly beforeHash: string
      readonly afterHash: string
    }
  | {
      readonly _tag: 'BrokerPositionSnapshotInvalid'
      readonly cause: unknown
    }
  | {
      readonly _tag: 'BrokerOpenOrderSnapshotChanged'
      readonly beforeHash: string
      readonly afterHash: string
    }
  | {
      readonly _tag: 'BrokerOpenOrderSnapshotInvalid'
      readonly cause: unknown
    }
  | {
      readonly _tag: 'IncreasingSellUnsupported'
      readonly symbol: string
      readonly currentQuantityAtoms: string
      readonly projectedQuantityAtoms: string
    }
  | {
      readonly _tag: 'CloseOnlyOrderNotReducing'
      readonly symbol: string
      readonly side: IntentOrderSide
      readonly currentQuantityAtoms: string
      readonly projectedQuantityAtoms: string
    }
  | {
      readonly _tag: 'PendingSellUncovered'
      readonly symbol: string
      readonly currentQuantityAtoms: string
      readonly pendingSellQuantityAtoms: string
    }
  | {
      readonly _tag: 'BoundedBrokerOrderInvalid'
      readonly symbol: string
    }

export interface ExecutionCapitalSnapshot {
  readonly account: Account
  readonly positions: readonly Position[]
  readonly openOrders: readonly Order[]
}

export interface FinalSubmitAuthorizationFailure {
  readonly _tag: string
}

export interface FinalSubmitAuthorization {
  <A, E, R>(intent: Intent, transmit: Effect.Effect<A, E, R>): Effect.Effect<A, E | FinalSubmitAuthorizationFailure, R>
}

export interface MutationAuthorityDependencies {
  readonly brokerMutation: BrokerMutationShape
  readonly finalSubmitAuthorization: FinalSubmitAuthorization
}

export interface ExecutionBrokerSubmitSnapshot extends ExecutionCapitalSnapshot {
  readonly asset: AssetObservation
  readonly shortConfiguration?: AccountConfigurationObservation
  readonly accountObservedAt: string
  readonly positionsObservedAt: string
  readonly ordersObservedAt: string
  readonly positionsConfirmedAt: string
  readonly ordersConfirmedAt: string
}

export interface ExecutionCapitalLimitContext {
  readonly closeOnly: boolean
  readonly maxBrokerStateAgeMs: number
  readonly maxNetExposureMicros: string
  readonly currentDailyTradedNotionalMicros: string
  readonly dayStartEquityMicros: string | null
  readonly maxDailyTradedNotionalMicros: string | null
  readonly peakEquityMicros: string
  readonly maxDrawdownMicros: string
  readonly hardCloseLimits?: Pick<ExecutionCapitalLimits, 'maxOrderNotionalMicros' | 'maxDailyLossMicros'>
  readonly regularEquityCloseAt?: string
  readonly riskPolicySchemaVersion?: Policy['schemaVersion']
  readonly sessionDrawdown?: SessionDrawdown
  readonly committedXenonTripleRisk?: boolean
  readonly committedShortBidMicros?: bigint
  readonly committedF1HedgeHeldDirSymbols?: readonly string[]
  /** Optional explicit proven F1/F3 hedge-eligible held symbols for dormant v62 open-stop netting. */
  readonly committedHedgeEligibleSymbols?: readonly string[]
  /** Optional explicit proven F1/F3 hedge eligibility for the candidate entry leg under dormant v62. */
  readonly committedCandidateHedgeEligible?: boolean
}

export type PersistedCapitalGrantRefreshFailure =
  | ExecutionAuthorityConstructionFailure
  | {
      readonly _tag: 'PersistedCapitalGrantHashMismatch'
      readonly expected: string
      readonly observed: string
    }
  | {
      readonly _tag: 'FreshAuthorityCapabilityMismatch'
    }

export type BrokerSubmitValidationFailure = ExecutionCapitalLimitFailure | InstrumentError
