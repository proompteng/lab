import type { RuntimeBuildMetadata } from '../config/model'
import type { RuntimeProvenance } from '../contracts'
import { CycleOperationsCondition } from '../cycle/observability'
import { BrokerAccess, CapitalAuthorityKind } from '../execution/authority'
import type { ExecutionPolicy } from '../execution/configuration'
import { executionControllerStatusHasCompletion } from '../execution/controller-status'
import { Authority } from '../execution/contracts'
import { currentEntryMarkets } from '../execution/trading-scope'
import { decodeInputReadiness } from '../market-data/intraday/input-readiness'
import {
  isReady,
  type AutonomousCyclePassObservation,
  type DependencyHealth,
  type RuntimeState,
} from '../runtime-state'
import { executionSessionReadiness } from './session-readiness'

const verifiedState = (dependency: DependencyHealth | undefined) => {
  if (dependency === undefined || dependency.status === 'UNKNOWN') return 'UNKNOWN'
  return dependency.status === 'AVAILABLE' ? 'CURRENT' : 'INVALID'
}

const accountingState = (state: RuntimeState) => {
  if (state.health.dependencies.tigerBeetle.status === 'UNKNOWN') return 'UNKNOWN'
  return state.health.dependencies.tigerBeetle.status === 'AVAILABLE' ? 'EXACT' : 'UNAVAILABLE'
}

export const publicAuthority = (authority: Authority): 'execution' | 'observe' =>
  authority === Authority.Execution ? 'execution' : 'observe'

const brokerPresentationReason = (broker: NonNullable<RuntimeState['broker']>): string | null => {
  const identityMismatch =
    broker.accountBound === false &&
    (broker.readAvailable === true ||
      broker.error === 'Alpaca account identity drift detected' ||
      broker.error?.includes('Alpaca credential resolved account ') === true ||
      broker.error?.includes('Alpaca account probe resolved ') === true)
  if (identityMismatch) return 'BROKER_ACCOUNT_IDENTITY_MISMATCH'
  if (broker.accountBound === null || broker.readAvailable === null) return 'BROKER_STATUS_NOT_CHECKED'
  if (broker.error?.startsWith('Alpaca account permission drift detected') === true) {
    return 'BROKER_ACCOUNT_PERMISSION_DRIFT'
  }
  if (
    broker.accountBound === true &&
    broker.readAvailable === false &&
    broker.observationFailure === 'CASH_FEES_PENDING'
  ) {
    return 'BROKER_CASH_FEES_PENDING'
  }
  if (broker.readAvailable === false) return 'BROKER_READ_UNAVAILABLE'
  if (broker.accountBound === false) return 'BROKER_ACCOUNT_BINDING_UNAVAILABLE'
  return broker.error === null ? null : 'BROKER_STATUS_UNAVAILABLE'
}

export const publicBrokerState = (state: RuntimeState) => {
  if (state.broker === null) {
    return {
      configured: false,
      accountBound: false,
      readAvailable: false,
      checkedAt: null,
      executionEligible: false,
      executionDisabledReason: 'ALPACA_NOT_CONFIGURED',
      reasonCode: 'ALPACA_NOT_CONFIGURED',
      error: null,
    } as const
  }
  const reasonCode = brokerPresentationReason(state.broker)
  return {
    configured: true,
    accountBound: state.broker.accountBound,
    readAvailable: state.broker.readAvailable,
    checkedAt: state.broker.checkedAt,
    executionEligible: state.broker.executionEligible,
    executionDisabledReason: state.broker.executionDisabledReason,
    reasonCode,
    error: state.broker.error === null ? null : reasonCode,
  } as const
}

const cyclePresentationReason = (error: string | null): string | null => {
  if (error === null) return null
  return error.includes('configured account ') && error.includes(' differs from the projected current or last cycle')
    ? 'CYCLE_ACCOUNT_IDENTITY_MISMATCH'
    : 'CYCLE_OBSERVATION_UNAVAILABLE'
}

const publicDependencies = (state: RuntimeState) => ({
  ...state.health.dependencies,
  cycle: {
    ...state.health.dependencies.cycle,
    error: cyclePresentationReason(state.health.dependencies.cycle.error),
  },
  cycleRunner: {
    ...state.health.dependencies.cycleRunner,
    error: state.health.dependencies.cycleRunner.error === null ? null : 'CYCLE_RUNNER_UNAVAILABLE',
  },
})

const publicCyclePass = (pass: AutonomousCyclePassObservation | null | undefined) => {
  if (pass === null || pass === undefined) return null
  if (pass.result === 'FAILURE') {
    return {
      result: pass.result,
      observedAt: pass.observedAt,
      operation: pass.operation,
      failure: pass.failure,
      reasonCode: 'AUTONOMOUS_CYCLE_PASS_FAILED',
    } as const
  }
  const inputReadiness = decodeInputReadiness(pass.readiness?.inputReadiness)
  return {
    result: pass.result,
    observedAt: pass.observedAt,
    outcome: pass.outcome,
    ...(pass.recoveryAction === undefined ? {} : { recoveryAction: pass.recoveryAction }),
    ...(pass.waitReason === undefined ? {} : { waitReason: pass.waitReason }),
    ...(pass.admissionProtection === undefined ? {} : { admissionProtection: pass.admissionProtection }),
    ...(pass.readiness === undefined
      ? {}
      : {
          readiness: {
            reason: pass.readiness.reason,
            ...(pass.readiness.accountProtectionReasons === undefined
              ? {}
              : { accountProtectionReasons: pass.readiness.accountProtectionReasons }),
            ...(pass.readiness.availableAt === undefined ? {} : { availableAt: pass.readiness.availableAt }),
            ...(pass.readiness.symbol === undefined ? {} : { symbol: pass.readiness.symbol }),
            ...(pass.readiness.eventAt === undefined ? {} : { eventAt: pass.readiness.eventAt }),
            ...(pass.readiness.requiredFeature === undefined
              ? {}
              : { requiredFeature: pass.readiness.requiredFeature }),
            ...(pass.readiness.snapshotQuery === undefined ? {} : { snapshotQuery: pass.readiness.snapshotQuery }),
            ...(inputReadiness === undefined ? {} : { inputReadiness }),
          },
        }),
  } as const
}

const publicAutonomousCycleLoop = (state: RuntimeState) => ({
  configured: state.autonomousCycleLoop.configured,
  owner: state.autonomousCycleLoop.owner ?? 'Process',
  startedAt: state.autonomousCycleLoop.startedAt,
  lastPass: publicCyclePass(state.autonomousCycleLoop.lastPass),
})

const publicExecutionController = (state: RuntimeState) => {
  const controller = state.executionController
  if (controller === undefined) {
    return {
      configured: false,
      controllerKeyHash: null,
      readAvailable: false,
      checkedAt: null,
      status: null,
      reasonCode: 'EXECUTION_CONTROLLER_NOT_CONFIGURED',
    } as const
  }
  const reasonCode =
    controller.readAvailable === false
      ? 'EXECUTION_CONTROLLER_STATUS_UNAVAILABLE'
      : controller.status === null
        ? 'EXECUTION_CONTROLLER_STATUS_NOT_PROJECTED'
        : executionControllerStatusHasCompletion(controller.status)
          ? null
          : 'EXECUTION_CONTROLLER_FIRST_PASS_PENDING'
  return {
    configured: true,
    controllerKeyHash: controller.controllerKey,
    readAvailable: controller.readAvailable,
    checkedAt: controller.checkedAt,
    status:
      controller.status === null
        ? null
        : executionControllerStatusHasCompletion(controller.status)
          ? {
              active: controller.status.active,
              planHash: controller.status.planHash,
              epoch: controller.status.epoch,
              lastSequence: controller.status.lastSequence,
              lastOutcome: controller.status.lastOutcome,
              lastReceiptHash: controller.status.lastReceiptHash,
              completedAt: controller.status.completedAt,
              nextDueAt: controller.status.nextDueAt ?? null,
              lastPass: publicCyclePass(controller.status.lastPass),
            }
          : {
              active: controller.status.active,
              planHash: controller.status.planHash,
              epoch: controller.status.epoch,
              lastSequence: null,
              lastOutcome: null,
              lastReceiptHash: null,
              completedAt: null,
              nextDueAt: null,
              lastPass: null,
            },
    reasonCode,
  } as const
}

const healthFailurePrefixes = [
  'postgresql: ',
  'signal: ',
  'tigerBeetle: ',
  'evidence: ',
  'cycle: ',
  'cycleRunner: ',
  'broker: ',
  'cycle clock: ',
] as const

const publicCycleRunnerFailure = (error: string): string => {
  const prefix = 'cycleRunner: '
  const prefixedAt = error.startsWith(prefix) ? 0 : error.indexOf(`; ${prefix}`)
  if (prefixedAt === -1) return error
  const segmentStart = prefixedAt === 0 ? 0 : prefixedAt + 2
  const contentStart = segmentStart + prefix.length
  const nextSegment = healthFailurePrefixes.reduce((nearest, candidatePrefix) => {
    const candidate = error.indexOf(`; ${candidatePrefix}`, contentStart)
    return candidate === -1 || (nearest !== -1 && candidate >= nearest) ? nearest : candidate
  }, -1)
  return `${error.slice(0, segmentStart)}cycleRunner: CYCLE_RUNNER_UNAVAILABLE${
    nextSegment === -1 ? '' : error.slice(nextSegment)
  }`
}

const publicRuntimeError = (
  state: RuntimeState,
  broker: ReturnType<typeof publicBrokerState>,
  dependencies: ReturnType<typeof publicDependencies>,
): string | null => {
  if (state.error === null) return null
  let publicError = publicCycleRunnerFailure(state.error)
  const brokerError = state.broker?.error
  if (brokerError !== null && brokerError !== undefined) {
    publicError = publicError.replaceAll(brokerError, broker.error ?? 'BROKER_STATUS_UNAVAILABLE')
  }
  if (state.cycle.error !== null) {
    publicError = publicError.replaceAll(
      state.cycle.error,
      cyclePresentationReason(state.cycle.error) ?? 'CYCLE_OBSERVATION_UNAVAILABLE',
    )
  }
  const cycleDependencyError = state.health.dependencies.cycle.error
  if (cycleDependencyError !== null) {
    publicError = publicError.replaceAll(
      cycleDependencyError,
      dependencies.cycle.error ?? 'CYCLE_OBSERVATION_UNAVAILABLE',
    )
  }
  const cycleRunnerError = state.health.dependencies.cycleRunner.error
  if (cycleRunnerError !== null) {
    publicError = publicError.replaceAll(cycleRunnerError, dependencies.cycleRunner.error ?? 'CYCLE_RUNNER_UNAVAILABLE')
  }
  return publicError
}

const publicCycleSnapshot = (snapshot: RuntimeState['cycle']['current']) =>
  snapshot === null
    ? null
    : {
        cycleId: snapshot.cycleId,
        signalSessionDate: snapshot.signalSessionDate,
        executionSessionDate: snapshot.executionSessionDate,
        executionCalendarSchemaVersion: snapshot.executionCalendarSchemaVersion,
        phase: snapshot.phase,
        snapshotId: snapshot.snapshotId,
        decisionHash: snapshot.decisionHash,
        terminalReason: snapshot.terminalReason,
        submissionOpenAt: snapshot.submissionOpenAt,
        submissionCutoffAt: snapshot.submissionCutoffAt,
        executionOpenAt: snapshot.executionOpenAt,
        executionCloseAt: snapshot.executionCloseAt,
        createdAt: snapshot.createdAt,
        updatedAt: snapshot.updatedAt,
        terminalAt: snapshot.terminalAt,
        ...(snapshot.entryAllocationReason === undefined
          ? {}
          : { entryAllocationReason: snapshot.entryAllocationReason }),
      }

const publicCycleReconciliation = (reconciliation: RuntimeState['cycle']['reconciliation']) =>
  reconciliation === null
    ? null
    : {
        reconciliationId: reconciliation.reconciliationId,
        status: reconciliation.status,
        discrepancyCount: reconciliation.discrepancyCount,
        reconciledAt: reconciliation.reconciledAt,
        coversLatestMutation: reconciliation.coversLatestMutation,
      }

const publicCycleState = (state: RuntimeState) =>
  state.cycle.condition === CycleOperationsCondition.Unknown
    ? {
        schemaVersion: state.cycle.schemaVersion,
        observationAvailable: false,
        condition: state.cycle.condition,
        reason: state.cycle.reason,
        checkedAt: state.cycle.checkedAt,
        zeroMutation: null,
        error: cyclePresentationReason(state.cycle.error),
      }
    : {
        ...state.cycle,
        current: publicCycleSnapshot(state.cycle.current),
        last: publicCycleSnapshot(state.cycle.last),
        reconciliation: publicCycleReconciliation(state.cycle.reconciliation),
        observationAvailable: true,
        error: cyclePresentationReason(state.cycle.error),
      }

export const statusFacts = (
  state: RuntimeState,
  execution: ExecutionPolicy,
  provenance: RuntimeProvenance,
  provenanceVerification: RuntimeBuildMetadata['verification'],
  runtimeReady = isReady(state),
) => {
  const broker = publicBrokerState(state)
  const dependencies = publicDependencies(state)
  const capitalActivationRealized = state.capitalActivation?._tag === 'Realized'
  const effectiveBrokerAccess = capitalActivationRealized ? BrokerAccess.Mutation : BrokerAccess.ReadOnly
  const effectiveCapitalAuthority = capitalActivationRealized ? CapitalAuthorityKind.Granted : CapitalAuthorityKind.None
  return {
    service: 'bayn',
    tradingScope: { entryMarkets: currentEntryMarkets, existingPositionExits: 'NORMAL_CAPITAL_AND_RISK_CHECKS' },
    operational: {
      status: state.status,
      ready: runtimeReady,
      probeSequence: state.health.sequence,
      checkedAt: state.health.checkedAt,
    },
    dependencies,
    data: {
      status: verifiedState(state.health.dependencies.signal),
    },
    accounting: {
      status: accountingState(state),
      economics: state.cycle.economics ?? null,
    },
    cycle: publicCycleState(state),
    autonomousCycleLoop: publicAutonomousCycleLoop(state),
    executionController: publicExecutionController(state),
    executionSession: executionSessionReadiness(state, runtimeReady),
    capitalActivation: state.capitalActivation ?? { _tag: 'NotConfigured' },
    broker,
    authority: {
      brokerEnvironment: execution.brokerIdentity?.environment ?? null,
      brokerAccess: effectiveBrokerAccess,
      capitalAuthority: effectiveCapitalAuthority,
      durable:
        state.cycle.condition === CycleOperationsCondition.Unknown
          ? {
              available: false,
            }
          : state.cycle.authority === null
            ? {
                available: true,
                configured: false,
                maximum: null,
                effective: null,
                kill: null,
                reason: null,
                updatedAt: null,
              }
            : {
                available: true,
                configured: true,
                maximum: publicAuthority(state.cycle.authority.maximum),
                effective: publicAuthority(state.cycle.authority.effective),
                kill: state.cycle.authority.kill.toLowerCase(),
                reason: state.cycle.authority.reason,
                updatedAt: state.cycle.authority.updatedAt,
              },
      brokerOrders: effectiveBrokerAccess === BrokerAccess.Mutation,
      capitalPromotion: effectiveCapitalAuthority !== CapitalAuthorityKind.None,
    },
    build: {
      sourceRevision: provenance.sourceRevision,
      image: provenance.image,
      verification: provenanceVerification,
    },
    error: publicRuntimeError(state, broker, dependencies),
  } as const
}
