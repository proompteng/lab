import { Effect, Option } from 'effect'
import { makeBrokerStateCache } from '../execution/broker-state-cache'

import type { ExecutionCycleClosureStoreShape } from '../db/execution-cycle-closure'
import { operationalError } from '../errors'
import type { ExecutionAuthority } from '../execution/authority'
import type { BlockedCycleIntentStoreShape } from '../execution/intents/blocked-cycle'
import { makeExecutionProgram, type ExecutionProgramDependencies } from '../execution/runtime-program'
import type { IntradayMarketDataService } from '../market-data/intraday/model'
import type { MutationCycleExecutionMode, ObserveAutonomousCycleInput } from '../observe-composition/model'
import { makeMutationAutonomousCycleStartup } from '../observe-composition/startup'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import type { buildMutationShadowCycleDecision } from '../observe-composition/decision-builder'
import { isBracketProtection } from '../execution/contracts'

export interface TradingEngineInput {
  readonly buildDecision: typeof buildMutationShadowCycleDecision
  readonly authority: ExecutionAuthority
  readonly riskPolicyHash: string
  readonly cycle: ObserveAutonomousCycleInput & {
    readonly intradayMarketData: IntradayMarketDataService
    readonly executionCycleClosureStore: ExecutionCycleClosureStoreShape
    readonly blockedCycleIntentStore: BlockedCycleIntentStoreShape
  }
  readonly execution: Omit<ExecutionProgramDependencies, 'riskPolicy' | 'isCloseOnlyIntent' | 'brokerStateCache'>
  readonly executionMode: MutationCycleExecutionMode
}

export const makeTradingEngine = (input: TradingEngineInput) =>
  Effect.gen(function* () {
    if (input.cycle.accountId !== input.authority.brokerIdentity.accountId)
      return yield* operationalError({
        component: 'config',
        operation: 'trading-engine',
        message: 'Trading engine cycle and broker authority must use the same account',
      })
    const brokerEnvironment = input.authority.brokerIdentity.environment
    const riskPolicy = yield* Effect.fromResult(
      strategyExecutionRiskPolicy(input.cycle.accountId, input.cycle.strategy, brokerEnvironment, input.riskPolicyHash),
    )
    const executionProgram = yield* Effect.fromResult(
      makeExecutionProgram(input.authority, {
        ...input.execution,
        operationTimeoutMs: input.execution.operationTimeoutMs ?? input.cycle.reconciliationPassTimeoutMs,
        allowPositiveLeaseRecovery: input.execution.allowPositiveLeaseRecovery ?? input.executionMode === 'CloseOnly',
        brokerStateCache: makeBrokerStateCache(input.cycle.accountId, input.cycle.authorityGenerationHash),
        riskPolicy,
        isCloseOnlyIntent: (intentId, knownIntent) =>
          knownIntent !== undefined
            ? knownIntent.protection !== undefined && !isBracketProtection(knownIntent.protection)
              ? Effect.succeed(true)
              : input.cycle.executionCycleClosureStore.containsIntent(intentId)
            : input.execution.intentStore
                .read(intentId)
                .pipe(
                  Effect.flatMap((stored) =>
                    Option.isSome(stored) &&
                    stored.value.intent.protection !== undefined &&
                    !isBracketProtection(stored.value.intent.protection)
                      ? Effect.succeed(true)
                      : input.cycle.executionCycleClosureStore.containsIntent(intentId),
                  ),
                ),
      }),
    ).pipe(
      Effect.mapError((cause) =>
        operationalError({
          component: 'config',
          operation: 'execution-program',
          message: 'Execution program requires validated mutation authority and risk policy',
          cause,
        }),
      ),
    )
    return {
      executionProgram,
      startCycle: makeMutationAutonomousCycleStartup(
        { ...input.cycle, brokerEnvironment, riskPolicyHash: input.riskPolicyHash, executionProgram },
        input.executionMode,
        input.buildDecision,
      ),
    }
  })
