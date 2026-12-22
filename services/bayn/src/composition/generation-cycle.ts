import { Effect, Exit, Ref, Semaphore } from 'effect'
import { getNextSnapshot, setup, type SnapshotFrom } from 'xstate'
import type { CycleRunnerError } from '../cycle/runner/model'

import {
  advanceRestrictedGenerationRecovery,
  recognizeRestrictedGenerationRebind,
  type TerminalGenerationRolloverReceipt,
} from '../blocked-generation-recovery'
import type { AuthorityState } from '../execution/contracts'
import { executionAuthorityDisposition } from '../execution/mandate'
import { OperationalError } from '../errors'
import type { RecoveryFirstCycleAdvance, RecoveryFirstCycleDriver } from '../observe-composition/model'
import { currentUtcInstant, utcInstantFromEpochMillis } from '../time'
import { withObservedStage } from '../telemetry'
import { runRestateAdvanceWithinTimeout } from '../observe-composition/recovery-driver'

export type RuntimeAuthorityDriverEvent =
  | { readonly type: 'AUTHORITY_CHANGED' }
  | { readonly type: 'HOLD_CONFIRMED' }
  | { readonly type: 'RESTRICTED_OR_CHANGED' }
  | { readonly type: 'HELD' }
  | { readonly type: 'CONTINUE' }
  | { readonly type: 'BEGIN_SETTLEMENT' }
  | { readonly type: 'SETTLED_AND_ROLLED_OVER' }
  | { readonly type: 'SETTLEMENT_WAITING' }
  | { readonly type: 'REARM' }
  | { readonly type: 'BOUND_OBSERVE_HELD' }
  | { readonly type: 'BOUND_OBSERVE_ACTIVE' }
  | { readonly type: 'BOUND_EXECUTION_MUTATION' }
  | { readonly type: 'BOUND_EXECUTION_CLOSE_ONLY' }
  | { readonly type: 'REBIND_FAILED' }
  | { readonly type: 'REARMED_EXECUTION_MUTATION' }
  | { readonly type: 'DEFERRED_CLOSE_ONLY' }
  | { readonly type: 'REARM_FAILED' }

export const runtimeAuthorityDriverMachine = setup({
  types: { events: {} as RuntimeAuthorityDriverEvent },
}).createMachine({
  id: 'runtimeAuthorityDriver',
  initial: 'Rebinding',
  states: {
    ObserveHeld: {
      on: {
        AUTHORITY_CHANGED: 'Rebinding',
        HOLD_CONFIRMED: 'ObserveHeld',
      },
    },
    ObserveActive: {
      on: {
        AUTHORITY_CHANGED: 'Rebinding',
        REARM: 'Rearming',
      },
    },
    ExecutionMutation: {
      on: {
        RESTRICTED_OR_CHANGED: 'Rebinding',
        HELD: 'ExecutionMutation',
        CONTINUE: 'ExecutionMutation',
      },
    },
    ExecutionCloseOnly: {
      on: {
        BEGIN_SETTLEMENT: 'SettlingTerminalGeneration',
        AUTHORITY_CHANGED: 'Rebinding',
        HELD: 'ExecutionCloseOnly',
      },
    },
    SettlingTerminalGeneration: {
      on: {
        SETTLED_AND_ROLLED_OVER: 'Rebinding',
        SETTLEMENT_WAITING: 'ExecutionCloseOnly',
        HELD: 'ExecutionCloseOnly',
      },
    },
    Rebinding: {
      on: {
        REARM: 'Rearming',
        BOUND_OBSERVE_HELD: 'ObserveHeld',
        BOUND_OBSERVE_ACTIVE: 'ObserveActive',
        BOUND_EXECUTION_MUTATION: 'ExecutionMutation',
        BOUND_EXECUTION_CLOSE_ONLY: 'ExecutionCloseOnly',
        REBIND_FAILED: 'Rebinding',
      },
    },
    Rearming: {
      on: {
        REARMED_EXECUTION_MUTATION: 'ExecutionMutation',
        DEFERRED_CLOSE_ONLY: 'ExecutionCloseOnly',
        REARM_FAILED: 'Rebinding',
      },
    },
  },
})

interface HeldObserveCycleInput {
  readonly authority: AuthorityState
  readonly riskPolicyStatus: 'Approved' | 'Rejected'
  readonly readAuthority: Effect.Effect<AuthorityState, OperationalError>
  readonly reconcile: Effect.Effect<void, OperationalError>
  readonly timeoutMs: number
  readonly reconciliationIntervalMs: number
}

/** A held OBSERVE account can reconcile without acquiring a capital grant or a mutation cycle. */
export const makeHeldObserveCycleDriver = (input: HeldObserveCycleInput) =>
  Effect.gen(function* () {
    if (executionAuthorityDisposition(input.authority) !== 'ObserveHeld')
      return yield* new OperationalError({
        component: 'strategy',
        operation: 'capital-activation',
        message: 'reconciliation-only initialization requires held OBSERVE authority',
        retryable: false,
      })
    const driverState = yield* Ref.make<SnapshotFrom<typeof runtimeAuthorityDriverMachine>>(
      runtimeAuthorityDriverMachine.resolveState({ value: 'ObserveHeld' }),
    )
    const transition = (event: RuntimeAuthorityDriverEvent) =>
      Ref.updateAndGet(driverState, (current) => getNextSnapshot(runtimeAuthorityDriverMachine, current, event))
    const permit = yield* Semaphore.make(1)
    const matches = (authority: AuthorityState): boolean =>
      executionAuthorityDisposition(authority) === 'ObserveHeld' &&
      authority.generationHash === input.authority.generationHash &&
      authority.version === input.authority.version &&
      authority.reason === input.authority.reason &&
      authority.updatedAt === input.authority.updatedAt
    const advance = runRestateAdvanceWithinTimeout<
      RecoveryFirstCycleAdvance,
      OperationalError | CycleRunnerError,
      never
    >(
      permit,
      Effect.gen(function* () {
        let rebind = (yield* Ref.get(driverState)).matches('Rebinding')
        if (!matches(yield* input.readAuthority)) {
          yield* transition({ type: 'AUTHORITY_CHANGED' })
          rebind = true
        } else {
          yield* input.reconcile.pipe(withObservedStage('bayn.execution.generation.reconcile-held'))
          if (!matches(yield* input.readAuthority)) {
            yield* transition({ type: 'AUTHORITY_CHANGED' })
            rebind = true
          } else {
            yield* transition({ type: 'HOLD_CONFIRMED' })
          }
        }
        const observedAt = yield* currentUtcInstant
        return {
          observation: {
            result: 'FAILURE',
            observedAt,
            operation: 'read-authority-slot',
            failure: 'context',
            message: rebind
              ? 'OBSERVE authority changed; preparing the current authority driver'
              : input.riskPolicyStatus === 'Rejected'
                ? 'OBSERVE authority remains held; configured capital risk policy is rejected; broker reconciliation completed without capital activation'
                : 'OBSERVE authority remains held; broker reconciliation completed without capital activation',
          },
          nextWakeAt: utcInstantFromEpochMillis(Date.parse(observedAt) + (rebind ? 1 : input.reconciliationIntervalMs)),
        } satisfies RecoveryFirstCycleAdvance
      }),
      input.timeoutMs,
      Effect.fail,
      'bayn.execution.generation-pass',
    )
    return {
      driver: {
        advance,
        timeoutMs: input.timeoutMs,
        onTimeout: (error: CycleRunnerError) => Effect.fail(error),
        nextDelayMs: input.reconciliationIntervalMs,
      } satisfies RecoveryFirstCycleDriver<never, CycleRunnerError | OperationalError>,
      needsRebind: Ref.get(driverState).pipe(Effect.map((state) => state.matches('Rebinding'))),
    }
  })

interface GenerationCycleInput {
  readonly generationHash: string
  readonly mode: 'Mutation' | 'CloseOnly'
  readonly readAuthority: Effect.Effect<AuthorityState, OperationalError>
  readonly reconcileWhenHeld: Effect.Effect<void, OperationalError>
  readonly settle: Effect.Effect<TerminalGenerationRolloverReceipt, OperationalError>
}

export const makeGenerationCycleDriver = <R>(input: GenerationCycleInput, driver: RecoveryFirstCycleDriver<R>) =>
  Effect.gen(function* () {
    const initialState = input.mode === 'Mutation' ? 'ExecutionMutation' : 'ExecutionCloseOnly'
    const driverState = yield* Ref.make<SnapshotFrom<typeof runtimeAuthorityDriverMachine>>(
      runtimeAuthorityDriverMachine.resolveState({ value: initialState }),
    )
    const transition = (event: RuntimeAuthorityDriverEvent) =>
      Ref.updateAndGet(driverState, (current) => getNextSnapshot(runtimeAuthorityDriverMachine, current, event))
    const permit = yield* Semaphore.make(1)
    const authorityReadBudgetMs = Math.max(1, Math.min(5_000, Math.floor(driver.timeoutMs / 6)))
    const readAuthority = input.readAuthority.pipe(
      Effect.timeoutOrElse({
        duration: authorityReadBudgetMs,
        orElse: () =>
          Effect.fail(
            new OperationalError({
              component: 'database',
              operation: 'read-authority',
              retryable: true,
              message: `Execution authority read exceeded its ${authorityReadBudgetMs}ms budget`,
            }),
          ),
      }),
      withObservedStage('bayn.execution.generation.read', { dependency: 'postgresql' }),
    )
    const disposition = (authority: AuthorityState): 'Continue' | 'Rebind' | 'Hold' => {
      if (authority.generationHash !== input.generationHash) return 'Rebind'
      const disposition = executionAuthorityDisposition(authority)
      if (disposition === 'ExecutionRecovery') return input.mode === 'CloseOnly' ? 'Continue' : 'Rebind'
      if (disposition === 'ExecutionClear') return input.mode === 'Mutation' ? 'Continue' : 'Rebind'
      return 'Hold'
    }
    const requestRebind = transition({
      type: input.mode === 'Mutation' ? 'RESTRICTED_OR_CHANGED' : 'AUTHORITY_CHANGED',
    })
    const settle = Effect.gen(function* () {
      yield* transition({ type: 'BEGIN_SETTLEMENT' })
      const recovery = yield* advanceRestrictedGenerationRecovery(
        Effect.void,
        input.settle.pipe(withObservedStage('bayn.execution.generation.settle')),
      )
      const authority = yield* readAuthority
      const step = recognizeRestrictedGenerationRebind(recovery, input.generationHash, authority.generationHash)
      const changed = step._tag !== 'Waiting'
      if (changed) {
        yield* transition({ type: 'SETTLED_AND_ROLLED_OVER' })
      } else if (disposition(authority) === 'Hold') {
        yield* transition({ type: 'HELD' })
      } else {
        yield* transition({ type: 'SETTLEMENT_WAITING' })
      }
      return { authority, changed }
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit)
          ? Ref.update(driverState, (current) =>
              current.matches('SettlingTerminalGeneration')
                ? getNextSnapshot(runtimeAuthorityDriverMachine, current, { type: 'SETTLEMENT_WAITING' })
                : current,
            )
          : Effect.void,
      ),
    )
    const advance = Effect.gen(function* () {
      let cycleInProgress = false
      return yield* runRestateAdvanceWithinTimeout<RecoveryFirstCycleAdvance, CycleRunnerError | OperationalError, R>(
        permit,
        Effect.gen(function* () {
          const before = disposition(yield* readAuthority)
          if (before !== 'Continue') {
            if (before === 'Rebind') yield* requestRebind
            else {
              yield* transition({ type: 'HELD' })
              yield* input.reconcileWhenHeld.pipe(withObservedStage('bayn.execution.generation.reconcile-held'))
            }
            return {
              observation: {
                result: 'FAILURE',
                observedAt: yield* currentUtcInstant,
                operation: 'read-authority-slot',
                failure: 'context',
                message:
                  before === 'Rebind'
                    ? 'execution generation changed; preparing the current authority driver'
                    : 'execution generation remains restricted by operator or authority policy',
              },
            } satisfies RecoveryFirstCycleAdvance
          }
          if (input.mode === 'CloseOnly') {
            const recovery = yield* settle
            if (recovery.changed) {
              return {
                observation: { result: 'SUCCESS', observedAt: yield* currentUtcInstant, outcome: 'RECOVERED' },
              } satisfies RecoveryFirstCycleAdvance
            }
            if (disposition(recovery.authority) === 'Hold') {
              yield* input.reconcileWhenHeld.pipe(withObservedStage('bayn.execution.generation.reconcile-held'))
              return {
                observation: {
                  result: 'FAILURE',
                  observedAt: yield* currentUtcInstant,
                  operation: 'read-authority-slot',
                  failure: 'context',
                  message: 'execution generation remains restricted by operator or authority policy',
                },
              } satisfies RecoveryFirstCycleAdvance
            }
          }
          cycleInProgress = true
          const advanced = yield* driver.advance
          cycleInProgress = false
          const after = disposition(yield* readAuthority)
          if (after === 'Rebind') yield* requestRebind
          else if (after === 'Continue' && input.mode === 'CloseOnly' && advanced.result !== undefined) yield* settle
          else if (input.mode === 'Mutation') yield* transition({ type: after === 'Hold' ? 'HELD' : 'CONTINUE' })
          return advanced
        }),
        driver.timeoutMs,
        (error) => (cycleInProgress ? driver.onTimeout(error) : Effect.fail(error)),
        'bayn.execution.generation-pass',
      )
    })
    return {
      driver: {
        ...driver,
        advance,
      } satisfies RecoveryFirstCycleDriver<R, CycleRunnerError | OperationalError>,
      needsRebind: Ref.get(driverState).pipe(Effect.map((state) => state.matches('Rebinding'))),
    }
  })

export const makeRebindingCycleDriver = <R, R2>(
  initial: {
    readonly driver: RecoveryFirstCycleDriver<R, CycleRunnerError | OperationalError>
    readonly needsRebind: Effect.Effect<boolean>
  },
  prepareNext: Effect.Effect<
    {
      readonly driver: RecoveryFirstCycleDriver<R, CycleRunnerError | OperationalError>
      readonly needsRebind: Effect.Effect<boolean>
    },
    OperationalError,
    R2
  >,
  runPass: (
    advance: Effect.Effect<RecoveryFirstCycleAdvance, CycleRunnerError | OperationalError, R | R2>,
  ) => Effect.Effect<RecoveryFirstCycleAdvance, CycleRunnerError | OperationalError, R | R2> = (advance) => advance,
) =>
  Effect.gen(function* () {
    let current = initial
    const rebindState = yield* Ref.make<SnapshotFrom<typeof runtimeAuthorityDriverMachine>>(
      runtimeAuthorityDriverMachine.resolveState({ value: 'ObserveActive' }),
    )
    const permit = yield* Semaphore.make(1)
    return {
      get nextDelayMs() {
        return current.driver.nextDelayMs
      },
      advance: permit.withPermit(
        runPass(
          Effect.gen(function* () {
            if (yield* current.needsRebind) {
              yield* Ref.update(rebindState, (state) =>
                getNextSnapshot(runtimeAuthorityDriverMachine, state, { type: 'AUTHORITY_CHANGED' }),
              )
              const next = yield* prepareNext.pipe(
                Effect.onExit((exit) =>
                  Exit.isFailure(exit)
                    ? Ref.update(rebindState, (state) =>
                        getNextSnapshot(runtimeAuthorityDriverMachine, state, { type: 'REBIND_FAILED' }),
                      )
                    : Ref.update(rebindState, (state) =>
                        getNextSnapshot(runtimeAuthorityDriverMachine, state, { type: 'BOUND_OBSERVE_ACTIVE' }),
                      ),
                ),
              )
              current = next
            }
            return yield* current.driver.advance
          }),
        ),
      ),
    }
  })
