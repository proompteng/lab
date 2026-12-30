import { Cause, Clock, Effect, Exit, Fiber, Ref, Result } from 'effect'

import { OrderCollection, SortDirection, type BrokerReadShape } from '../broker/alpaca/model'
import { verifyBrokerAccountPermissions, type BrokerAccountPreflightFailure } from '../broker/alpaca/preflight'
import { BrokerReadError } from '../broker/alpaca/failures'
import { requireSettledCashFees, type ObservedBrokerState } from '../broker/alpaca/observed-snapshot'
import type { RuntimeConfig } from '../config/model'
import { operationalError } from '../errors'
import { databaseOperation, withinDeadline } from '../operations'
import { type BrokerConfiguration, type RuntimeState } from '../runtime-state'
import { utcInstantFromEpochMillisResult } from '../time'
import { deriveHealthLogDecisions, deriveHealthTransition } from './decisions'
import { verifyConcurrentCycles } from './concurrent-cycles'
import type {
  AutonomousCycleFiberObservation,
  BrokerHealthObservation,
  BrokerProbe,
  CycleObservationBinding,
  ExecutionControllerProbe,
  HealthDependencies,
  HealthLogDecision,
  HealthProbeResults,
  ProbeResult,
} from './model'

const probeFailureMessage = <E>(cause: Cause.Cause<E>, fallback: string): string => {
  const errors = Cause.prettyErrors(cause).map((error) => error.message)
  return errors.join('; ') || fallback
}

const observe = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  fallback = 'unknown probe failure',
): Effect.Effect<ProbeResult<A>, never, R> =>
  Effect.flatMap(Effect.exit(effect), (exit): Effect.Effect<ProbeResult<A>> => {
    if (Exit.isSuccess(exit)) return Effect.succeed({ _tag: 'Available', value: exit.value })
    if (Cause.hasInterrupts(exit.cause)) return Effect.interrupt
    const failure = Cause.findError(exit.cause)
    const observationFailure =
      exit.cause.reasons.length === 1 &&
      Result.isSuccess(failure) &&
      failure.success instanceof BrokerReadError &&
      failure.success.observationFailure === 'NO_ADMISSIBLE_CUT'
        ? failure.success.observationFailure
        : undefined
    return Effect.succeed({
      _tag: 'Unavailable',
      error: probeFailureMessage(exit.cause, fallback),
      ...(observationFailure === undefined ? {} : { observationFailure }),
    })
  })

const renderBrokerPermissionFailure = (failure: BrokerAccountPreflightFailure): string => {
  switch (failure._tag) {
    case 'BrokerAccountNotActive':
      return `account status is ${failure.status}, expected ACTIVE`
    case 'BrokerAccountBlocked':
      return 'account is blocked'
    case 'BrokerTradingBlocked':
      return 'trading is blocked'
    case 'BrokerTransfersBlocked':
      return 'transfers are blocked'
    case 'BrokerTradingSuspendedByUser':
      return 'trading is suspended by the user'
    case 'BrokerFractionalTradingDisabled':
      return 'fractional trading is disabled'
  }
}

const namedBrokerRead = <A, E, R>(
  behavior: string,
  effect: Effect.Effect<A, E, R>,
  timeoutMs: number,
): Effect.Effect<ProbeResult<A>, never, R> =>
  observe(effect, `unknown ${behavior} failure`).pipe(
    Effect.map(
      (result): ProbeResult<A> =>
        result._tag === 'Available'
          ? result
          : {
              ...result,
              error: `Alpaca ${behavior} unavailable: ${result.error}`,
            },
    ),
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.succeed({
          _tag: 'Unavailable' as const,
          error: `Alpaca ${behavior} timed out after ${timeoutMs}ms`,
        }),
    }),
  )

const observeBrokerComponents = (read: BrokerReadShape, timeoutMs: number) =>
  Effect.all(
    {
      account: namedBrokerRead('account read', read.account, timeoutMs),
      accountConfiguration: namedBrokerRead('account configuration read', read.accountConfiguration, timeoutMs),
      positions: namedBrokerRead('positions read', read.positions, timeoutMs),
      openOrders: namedBrokerRead(
        'open orders read',
        read.orders({ status: OrderCollection.Open, limit: 1 }),
        timeoutMs,
      ),
      recentOrders: namedBrokerRead(
        'recent orders read',
        read.orders({ status: OrderCollection.All, limit: 1, direction: SortDirection.Descending }),
        timeoutMs,
      ),
      fills: namedBrokerRead(
        'recent fills read',
        read.fillActivities({ pageSize: 1, direction: SortDirection.Descending }),
        timeoutMs,
      ),
    },
    { concurrency: 6 },
  ).pipe(Effect.map((results) => ({ ...results, projection: undefined })))

const observeBrokerProjection = (snapshot: Effect.Effect<ObservedBrokerState, BrokerReadError>, timeoutMs: number) => {
  const component = <A>(behavior: string, result: ProbeResult<A>): ProbeResult<A> =>
    result._tag === 'Available' ? result : { ...result, error: `Alpaca ${behavior} unavailable: ${result.error}` }
  return observe(snapshot).pipe(
    Effect.map((result) => {
      const select = <A>(behavior: string, get: (value: ObservedBrokerState) => A): ProbeResult<A> =>
        component(behavior, result._tag === 'Available' ? { _tag: 'Available', value: get(result.value) } : result)
      return {
        account: select('account read', (value) => value.snapshot.account),
        accountConfiguration: select('account configuration read', (value) => value.configuration),
        positions: select('positions read', (value) => value.snapshot.positions),
        openOrders: select('open orders read', (value) => value.openOrders),
        recentOrders: select('recent orders read', (value) => value.recentOrders),
        fills: select('recent fills read', (value) => value.recentFills),
        projection: result._tag === 'Available' ? result.value : undefined,
      }
    }),
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => {
        const timedOut = (behavior: string): ProbeResult<never> => ({
          _tag: 'Unavailable',
          error: `Alpaca ${behavior} timed out after ${timeoutMs}ms`,
        })
        return Effect.succeed({
          account: timedOut('account read'),
          accountConfiguration: timedOut('account configuration read'),
          positions: timedOut('positions read'),
          openOrders: timedOut('open orders read'),
          recentOrders: timedOut('recent orders read'),
          fills: timedOut('recent fills read'),
          projection: undefined,
        })
      },
    }),
  )
}

const observeBroker = (
  { read, expectedAccountId }: BrokerProbe,
  timeoutMs: number,
): Effect.Effect<ProbeResult<BrokerHealthObservation>> =>
  (read.projection?.healthSnapshot === undefined
    ? observeBrokerComponents(read, timeoutMs)
    : observeBrokerProjection(read.projection.healthSnapshot, timeoutMs)
  ).pipe(
    Effect.flatMap(({ projection, ...results }): Effect.Effect<ProbeResult<BrokerHealthObservation>> => {
      const failures = Object.values(results).flatMap((result) => (result._tag === 'Unavailable' ? [result] : []))
      if (failures.length > 0) {
        const observationFailure = failures[0]?.observationFailure
        return Effect.succeed({
          _tag: 'Unavailable',
          error: failures.map((failure) => failure.error).join('; '),
          ...(observationFailure !== undefined &&
          failures.every((failure) => failure.observationFailure === observationFailure)
            ? { observationFailure }
            : {}),
        })
      }

      if (results.account._tag !== 'Available' || results.accountConfiguration._tag !== 'Available') {
        return Effect.succeed({ _tag: 'Unavailable', error: 'Alpaca continuous broker-read health did not complete' })
      }
      const account = results.account.value.value
      const permissions = verifyBrokerAccountPermissions(account, results.accountConfiguration.value.value)
      const permissionError = Result.isFailure(permissions)
        ? `Alpaca account permission drift detected: ${renderBrokerPermissionFailure(permissions.failure)}`
        : null
      const observed = { _tag: 'Available', value: { accountId: account.id, permissionError } } as const
      // Only a current projection for the expected account with valid permissions can prove a fee-only wait.
      if (permissionError !== null || account.id !== expectedAccountId || projection === undefined) {
        return Effect.succeed(observed)
      }
      return requireSettledCashFees(projection).pipe(
        Effect.match({
          onSuccess: () => ({ ...observed, value: { ...observed.value, projection } }),
          onFailure: ({ message, observationFailure }): ProbeResult<BrokerHealthObservation> =>
            observationFailure === 'CASH_FEES_PENDING'
              ? {
                  _tag: 'Available',
                  value: { accountId: account.id, permissionError: null, cashFeesPendingError: message },
                }
              : {
                  _tag: 'Unavailable',
                  error: message,
                  ...(observationFailure === undefined ? {} : { observationFailure }),
                },
        }),
      )
    }),
  )

const sampleAutonomousCycleFiber = (fiber: Fiber.Fiber<void, never> | undefined): AutonomousCycleFiberObservation => {
  if (fiber === undefined) return { _tag: 'NotProvided' }
  const exit = fiber.pollUnsafe()
  if (exit === undefined) return { _tag: 'Running' }
  if (Exit.isSuccess(exit)) return { _tag: 'ExitedSuccessfully' }
  return {
    _tag: 'ExitedWithFailure',
    error: probeFailureMessage(exit.cause, Cause.pretty(exit.cause)),
  }
}

const brokerConfiguration = (broker: BrokerProbe | undefined): BrokerConfiguration | undefined =>
  broker === undefined
    ? undefined
    : {
        expectedAccountId: broker.expectedAccountId,
        executionEligible: broker.executionEligible,
        executionDisabledReason: broker.executionDisabledReason,
      }

const interpretHealthLogs = (decisions: readonly HealthLogDecision[]): Effect.Effect<void> =>
  Effect.forEach(
    decisions,
    (decision) => {
      const log = decision.level === 'INFO' ? Effect.logInfo : Effect.logWarning
      return log(decision.message).pipe(Effect.annotateLogs(decision.annotations))
    },
    { discard: true },
  )

const collectHealthProbeResults = (
  config: RuntimeConfig,
  dependencies: HealthDependencies,
  broker: BrokerProbe | undefined,
  cycleObservation: CycleObservationBinding,
  executionController: ExecutionControllerProbe | undefined,
): Effect.Effect<HealthProbeResults, never> => {
  const cycleBindingId = cycleObservation._tag === 'Exact' ? cycleObservation.bindingId : undefined
  return Effect.map(
    Effect.all(
      [
        observe(
          withinDeadline(
            databaseOperation(dependencies.postgresql, 'continuous-health'),
            config.operationTimeoutMs,
            'database',
            'continuous-health',
          ),
        ),
        dependencies.marketData === undefined
          ? Effect.void
          : observe(
              withinDeadline(
                dependencies.marketData.check.pipe(Effect.asVoid),
                config.operationTimeoutMs,
                'market-data',
                'continuous-health',
              ),
            ),
        observe(withinDeadline(dependencies.journal.check, config.operationTimeoutMs, 'journal', 'continuous-health')),
        observe(
          cycleBindingId === undefined
            ? Effect.fail(
                operationalError({
                  component: 'database',
                  operation: 'cycle-observability',
                  message: 'cycle observation binding is unavailable',
                }),
              )
            : withinDeadline(
                databaseOperation(
                  dependencies.cycleObservability.read(cycleBindingId, broker?.expectedAccountId),
                  'cycle-observability',
                ),
                config.operationTimeoutMs,
                'database',
                'cycle-observability',
              ),
        ),
        broker === undefined ? Effect.succeed(null) : observeBroker(broker, config.operationTimeoutMs),
        executionController === undefined
          ? Effect.succeed(null)
          : observe(
              withinDeadline(
                executionController.read(executionController.controllerKey).pipe(
                  Effect.mapError((cause) =>
                    operationalError({
                      component: cause._tag === 'OperationalError' ? cause.component : 'database',
                      operation: 'execution-controller-status',
                      message: 'execution controller status read failed',
                      cause,
                    }),
                  ),
                ),
                config.operationTimeoutMs,
                'database',
                'execution-controller-status',
              ),
              'execution controller status unavailable',
            ),
      ],
      { concurrency: 6 },
    ),
    ([postgresql, signal, tigerBeetle, cycle, brokerResult, executionControllerResult]) => ({
      postgresql,
      ...(signal === undefined ? {} : { signal }),
      tigerBeetle,
      cycle:
        cycle._tag === 'Available'
          ? {
              ...cycle,
              value: verifyConcurrentCycles(
                cycle.value,
                brokerResult?._tag === 'Available' ? brokerResult.value.projection : undefined,
              ),
            }
          : cycle,
      broker: brokerResult,
      executionController: executionControllerResult,
    }),
  )
}

const defaultCycleObservationBinding: CycleObservationBinding = { _tag: 'Unavailable' }

export const checkHealth = (
  config: RuntimeConfig,
  state: Ref.Ref<RuntimeState>,
  dependencies: HealthDependencies,
  broker?: BrokerProbe,
  autonomousCycleFiber?: Fiber.Fiber<void, never>,
  cycleObservation: CycleObservationBinding = defaultCycleObservationBinding,
  executionController?: ExecutionControllerProbe,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const results = yield* collectHealthProbeResults(
      config,
      dependencies,
      broker,
      cycleObservation,
      executionController,
    )
    const checkedAtMs = yield* Clock.currentTimeMillis
    const checkedAtResult = utcInstantFromEpochMillisResult(checkedAtMs)
    const clock = Result.match(checkedAtResult, {
      onFailure: (failure) => ({ _tag: 'Unavailable' as const, observedAtMs: checkedAtMs, failure }),
      onSuccess: (checkedAt) => ({ _tag: 'Available' as const, checkedAt, checkedAtMs }),
    })
    const cycleFiber = sampleAutonomousCycleFiber(autonomousCycleFiber)
    const transition = yield* Ref.modify(state, (current) => {
      const decision = deriveHealthTransition(current, {
        config,
        results,
        broker: brokerConfiguration(broker),
        cycleFiber,
        clock,
      })
      return [decision, decision.next] as const
    })
    yield* interpretHealthLogs(deriveHealthLogDecisions(transition))
  }).pipe(Effect.withLogSpan('health'))
