import { Effect, Result } from 'effect'
import type { BrokerEnvironment } from '../broker/identity'
import { embeddedRuntimeIdentity } from '../build'
import { entryAblationBehaviorHash, makeEntryAblationPolicy } from '../jev/entry-ablation-policy'
import { jevBehaviorHashForProtocol } from '../jev/protocol'
import { usesSetupPolicyBinding } from '../jev/protocol-features'
import { verifyEmbeddedSetupBuilderIdentity } from '../jev/setups/builder-identity'
import { makeRepeatedMomentumPolicy, repeatedMomentumBehaviorHash } from '../strategy/repeated-momentum/policy'
import {
  intradayAlphaBehaviorHash,
  intradayAlphaV2BehaviorHash,
  intradayAlphaV4BehaviorHash,
  makeIntradayAlphaPolicy,
  makeIntradayAlphaV4Policy,
  makePureEtfPolicy,
} from '../strategy/intraday-alpha/policy'
import type { AutonomousCycleDriverStartup } from '../app'
import { makeCycleExecutionPolicyFromModel } from '../cycle/construction'
import { AuthorityGenerationStore } from '../db/execution-store/contract'
import { makeStrategyProtocolHashResult } from '../contracts'
import { OperationalError, operationalError } from '../errors'
import { Authority, type AuthorityState } from '../execution/contracts'
import { canonicalHashV1Result } from '../hash'
import { loadActiveStrategyProtocol, loadSharedJevProtocol, strategyTradingProtocol } from '../strategy'
import type {
  MutationAutonomousCycleInput,
  MutationCycleExecutionMode,
  ObserveAutonomousCycleInput,
  ObserveStartupPreparation,
  RecoveryFirstCycleDriver,
  RecoveryFirstRuntime,
} from './model'
import { strategyExecutionRiskPolicy } from '../execution/risk-policy'
import { validateMutationExecutionProgram } from './execution-cycle'
import { makeRecoveryFirstCycleDriver, mutationDecisionBuilder, observeDecisionBuilder } from './recovery-driver'
import type { buildMutationShadowCycleDecision } from './decision-builder'

export const prepareObserveStartup = (
  input: ObserveAutonomousCycleInput,
): Result.Result<ObserveStartupPreparation, OperationalError> => {
  const definition = input.strategy.definition
  if (definition.name !== 'jev' || definition.holdingPeriod !== 'INTRADAY') {
    return Result.fail(
      operationalError({
        component: 'strategy',
        operation: 'cycle-policy',
        message: 'autonomous execution requires the active Jev strategy',
      }),
    )
  }
  const parameterHash = canonicalHashV1Result(definition.parameters)
  if (Result.isFailure(parameterHash)) {
    return Result.fail(
      operationalError({
        component: 'strategy',
        operation: 'cycle-policy',
        message: 'strategy definition parameters are not canonically hashable',
        cause: parameterHash.failure,
      }),
    )
  }
  const parameterSchemaVersion = definition.parameters.schemaVersion
  const ablation = parameterSchemaVersion === 'bayn.entry-ablation-policy.v1'
  const momentum = parameterSchemaVersion === 'bayn.repeated-momentum-policy.v1'
  const alpha = parameterSchemaVersion === 'bayn.intraday-alpha-policy.v2'
  const pureEtf = parameterSchemaVersion === 'bayn.intraday-alpha-policy.v3'
  const alphaV4 = parameterSchemaVersion === 'bayn.intraday-alpha-policy.v4'
  if (
    definition.name !== input.strategy.provenance.strategy.name ||
    input.strategy.provenance.strategy.behaviorHash !==
      (alphaV4
        ? intradayAlphaV4BehaviorHash
        : pureEtf
          ? intradayAlphaBehaviorHash
          : alpha
            ? intradayAlphaV2BehaviorHash
            : momentum
              ? repeatedMomentumBehaviorHash
              : ablation
                ? entryAblationBehaviorHash
                : jevBehaviorHashForProtocol(definition.parameters)) ||
    parameterSchemaVersion !== input.strategy.provenance.strategy.parameterSchemaVersion ||
    parameterHash.success !== input.strategy.provenance.strategy.parameterHash
  ) {
    return Result.fail(
      operationalError({
        component: 'strategy',
        operation: 'cycle-policy',
        message: 'strategy definition does not match its runtime provenance',
      }),
    )
  }
  const sourceProtocolHashes =
    alphaV4 || pureEtf || alpha || momentum || ablation
      ? loadSharedJevProtocol().pipe(
          Result.flatMap((protocol) =>
            canonicalHashV1Result(
              alphaV4
                ? makeIntradayAlphaV4Policy(protocol)
                : pureEtf
                  ? makePureEtfPolicy(protocol)
                  : alpha
                    ? makeIntradayAlphaPolicy(protocol)
                    : momentum
                      ? makeRepeatedMomentumPolicy(protocol)
                      : makeEntryAblationPolicy(protocol),
            ),
          ),
          Result.map((hash): readonly string[] => [hash]),
        )
      : Result.all([
          loadActiveStrategyProtocol().pipe(Result.flatMap(canonicalHashV1Result)),
          loadSharedJevProtocol().pipe(Result.flatMap(canonicalHashV1Result)),
        ]).pipe(Result.map((hashes): readonly string[] => hashes))
  if (Result.isFailure(sourceProtocolHashes) || !sourceProtocolHashes.success.includes(parameterHash.success)) {
    return Result.fail(
      operationalError({
        component: 'strategy',
        operation: 'cycle-policy',
        message: 'Jev autonomous execution requires the source-controlled protocol',
        ...(Result.isFailure(sourceProtocolHashes) ? { cause: sourceProtocolHashes.failure } : {}),
      }),
    )
  }
  if (usesSetupPolicyBinding(definition.parameters) && embeddedRuntimeIdentity !== undefined) {
    const verifiedBuilders = verifyEmbeddedSetupBuilderIdentity(undefined, true)
    if (Result.isFailure(verifiedBuilders)) {
      return Result.fail(
        operationalError({
          component: 'strategy',
          operation: 'cycle-policy',
          message: 'embedded setup builder identity does not match compiled serving builders',
          cause: verifiedBuilders.failure,
        }),
      )
    }
  }
  const executionModel = strategyTradingProtocol(input.strategy).executionModel
  return Result.flatMap(
    Result.mapError(makeCycleExecutionPolicyFromModel(executionModel), (cause) =>
      operationalError({
        component: 'strategy',
        operation: 'cycle-policy',
        message: 'autonomous cycle execution policy construction failed',
        cause,
      }),
    ),
    (executionPolicy) =>
      executionPolicy.schemaVersion !== 'bayn.autonomous-cycle-execution-policy.v3'
        ? Result.fail(
            operationalError({
              component: 'strategy',
              operation: 'cycle-policy',
              message: 'intraday execution requires the session-relative v3 cycle policy',
            }),
          )
        : Result.mapError(makeStrategyProtocolHashResult(input.strategy.provenance.strategy), (cause) =>
            operationalError({
              component: 'strategy',
              operation: 'cycle-policy',
              message: 'strategy protocol hash construction failed',
              cause,
            }),
          ).pipe(
            Result.map((strategyProtocolHash) => ({
              executionModel,
              executionPolicy,
              strategyProtocolHash,
            })),
          ),
  )
}

const validateObserveAuthorityInitialization = (
  authority: AuthorityState,
  input: ObserveAutonomousCycleInput,
): Result.Result<AuthorityState, OperationalError> =>
  authority.generationHash !== input.authorityGenerationHash ||
  authority.maximum !== Authority.Observe ||
  authority.effective !== Authority.Observe
    ? Result.fail(
        operationalError({
          component: 'database',
          operation: 'authority',
          message: 'OBSERVE authority initialization returned incompatible state',
        }),
      )
    : Result.succeed(authority)

const initializeObserveAuthority = (
  input: ObserveAutonomousCycleInput,
): Effect.Effect<AuthorityState, OperationalError, AuthorityGenerationStore> =>
  AuthorityGenerationStore.pipe(
    Effect.flatMap((executionStore) =>
      executionStore.ensureAuthorityGeneration({
        generationHash: input.authorityGenerationHash,
        maximum: Authority.Observe,
      }),
    ),
    Effect.mapError((cause) =>
      operationalError({
        component: 'database',
        operation: 'authority',
        message: 'OBSERVE authority initialization failed',
        cause,
      }),
    ),
    Effect.flatMap((authority) => Effect.fromResult(validateObserveAuthorityInitialization(authority, input))),
  )

export const makeObserveAutonomousCycleStartup =
  (
    input: ObserveAutonomousCycleInput & { readonly brokerEnvironment: BrokerEnvironment },
  ): AutonomousCycleDriverStartup<RecoveryFirstCycleDriver, AuthorityGenerationStore, RecoveryFirstRuntime> =>
  (startup) =>
    Effect.gen(function* () {
      const preparation = yield* Effect.fromResult(prepareObserveStartup(input))
      const policy = yield* Effect.fromResult(
        strategyExecutionRiskPolicy(input.accountId, input.strategy, input.brokerEnvironment, input.riskPolicyHash),
      )
      yield* initializeObserveAuthority(input)
      return yield* Effect.fromResult(
        makeRecoveryFirstCycleDriver(
          input,
          startup,
          preparation,
          policy,
          { _tag: 'RecoveryOnly' },
          observeDecisionBuilder(input, preparation, policy),
          'autonomous cycle loop',
        ),
      )
    })

export const makeMutationAutonomousCycleStartup =
  (
    input: MutationAutonomousCycleInput,
    executionMode: MutationCycleExecutionMode,
    buildDecision: typeof buildMutationShadowCycleDecision,
  ): AutonomousCycleDriverStartup<RecoveryFirstCycleDriver, never, RecoveryFirstRuntime> =>
  (startup) =>
    Effect.gen(function* () {
      const preparation = yield* Effect.fromResult(prepareObserveStartup(input))
      yield* Effect.fromResult(validateMutationExecutionProgram(input))
      const policy = yield* Effect.fromResult(
        strategyExecutionRiskPolicy(input.accountId, input.strategy, input.brokerEnvironment, input.riskPolicyHash),
      )
      return yield* Effect.fromResult(
        makeRecoveryFirstCycleDriver(
          input,
          startup,
          preparation,
          policy,
          executionMode === 'RecoveryOnly'
            ? { _tag: 'RecoveryOnly' }
            : { _tag: executionMode, executionProgram: input.executionProgram },
          mutationDecisionBuilder(input, preparation, policy, buildDecision),
          'mutation autonomous cycle loop',
        ),
      )
    })
