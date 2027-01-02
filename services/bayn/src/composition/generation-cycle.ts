import { Effect, Ref, Semaphore } from 'effect'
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
    const rebindNeeded = yield* Ref.make(false)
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
        let rebind = yield* Ref.get(rebindNeeded)
        if (!matches(yield* input.readAuthority)) {
          yield* Ref.set(rebindNeeded, true)
          rebind = true
        } else {
          yield* input.reconcile.pipe(withObservedStage('bayn.execution.generation.reconcile-held'))
          if (!matches(yield* input.readAuthority)) {
            yield* Ref.set(rebindNeeded, true)
            rebind = true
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
      needsRebind: Ref.get(rebindNeeded),
    }
  })

const readOnlyMutationWaitReasons = new Set<string>([
  'JEV_POSITION_HELD',
  'AWAITING_SUBMISSION_OPEN',
  'AWAITING_CLOSE_WINDOW',
  'ENTRY_INTENTS_SETTLED_UNTIL_CLOSE',
  'BROKER_OBSERVATION_PENDING',
])

const isReadOnlyMutationPass = (advanced: RecoveryFirstCycleAdvance): boolean => {
  if (advanced.observation.result !== 'SUCCESS' || advanced.result === undefined) return false
  const { result } = advanced
  if (result.outcome === 'WINDOW_CLOSED' || result.outcome === 'ADMISSION_WAITING') return true
  if (result.outcome !== 'RECOVERED' || result.action !== 'WAITING') return false
  return (
    result.readiness !== undefined ||
    (result.waitReason !== undefined && readOnlyMutationWaitReasons.has(result.waitReason))
  )
}

interface GenerationCycleInput {
  readonly generationHash: string
  readonly mode: 'Mutation' | 'CloseOnly'
  readonly readAuthority: Effect.Effect<AuthorityState, OperationalError>
  readonly reconcileWhenHeld: Effect.Effect<void, OperationalError>
  readonly settle: Effect.Effect<TerminalGenerationRolloverReceipt, OperationalError>
}

export const makeGenerationCycleDriver = <R>(input: GenerationCycleInput, driver: RecoveryFirstCycleDriver<R>) =>
  Effect.gen(function* () {
    const rebindNeeded = yield* Ref.make(false)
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
    const requestRebind = Ref.set(rebindNeeded, true)
    const settle = Effect.gen(function* () {
      const recovery = yield* advanceRestrictedGenerationRecovery(
        Effect.void,
        input.settle.pipe(withObservedStage('bayn.execution.generation.settle')),
      )
      const authority = yield* readAuthority
      const step = recognizeRestrictedGenerationRebind(recovery, input.generationHash, authority.generationHash)
      const changed = step._tag !== 'Waiting'
      if (changed) {
        yield* requestRebind
      }
      return { authority, changed }
    })
    const advance = Effect.gen(function* () {
      let cycleInProgress = false
      return yield* runRestateAdvanceWithinTimeout<RecoveryFirstCycleAdvance, CycleRunnerError | OperationalError, R>(
        permit,
        Effect.gen(function* () {
          const before = disposition(yield* readAuthority)
          if (before !== 'Continue') {
            if (before === 'Rebind') yield* requestRebind
            else {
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
          if (input.mode === 'Mutation' && isReadOnlyMutationPass(advanced)) {
            return advanced
          }
          const after = disposition(yield* readAuthority)
          if (after === 'Rebind') yield* requestRebind
          else if (after === 'Continue' && input.mode === 'CloseOnly' && advanced.result !== undefined) yield* settle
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
      needsRebind: Ref.get(rebindNeeded),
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
    const permit = yield* Semaphore.make(1)
    return {
      get nextDelayMs() {
        return current.driver.nextDelayMs
      },
      advance: permit.withPermit(
        runPass(
          Effect.gen(function* () {
            if (yield* current.needsRebind) {
              current = yield* prepareNext
            }
            return yield* current.driver.advance
          }),
        ),
      ),
    }
  })
