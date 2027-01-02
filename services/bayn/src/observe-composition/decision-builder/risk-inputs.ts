import { Result } from 'effect'

import type { EquityShortEligibility } from '../../execution/equity-short'
import { deriveExecutionIntentPricing } from '../../execution/intent-pricing'
import { legacyRiskStateSchemaVersion } from '../../execution/legacy-wire'
import type { ProtectionCloseBasis } from '../../execution/protection-close-basis'
import type { CycleExecutionModel } from '../../execution-model-contract'
import type { ExecutionSessionBinding } from '../../execution-session'
import { isJevProtocolV62OrNewer } from '../../jev/protocol-features'
import { BrokerMode, type EntryQuoteFreshness, type State } from '../../risk'
import type { ExecutionDecisionInput, ShadowDeltaRiskInput } from '../../shadow-decision'
import type { ExecutionMarketDataBinding } from '../../shadow-decision-contract'
import type { TargetPlanResult } from '../../target-planner/index'
import {
  compositionFailure,
  type ClosePlanningState,
  type ObserveAuthorityObservation,
  type ObserveDecisionCompositionFailure,
  type ObserveDecisionFacts,
  type ObserveDecisionInput,
} from './contracts'

export const executionRiskContext = (
  reconciliation: ClosePlanningState,
  authorityObservation: ObserveAuthorityObservation,
): ExecutionDecisionInput['riskContext'] => ({
  authority: authorityObservation.authority,
  authorityObservedAt: authorityObservation.observedAt,
  unknownMutationCount: reconciliation.riskContext.unknownMutationCount,
  dailyTradedNotionalMicros: reconciliation.riskContext.dailyTradedNotionalMicros,
  dayStartEquityMicros: reconciliation.riskContext.dayStartEquityMicros,
  peakEquityMicros: reconciliation.riskContext.peakEquityMicros,
})

export type RiskInputPreparation = {
  readonly equityShortEntries?: Readonly<Record<string, EquityShortEligibility>>
  readonly limitSlippageBps: number
  /** Optional per-symbol limit slippage override (e.g. mixed trade-anchored + tight-quoted v62 baskets). */
  readonly limitSlippageBpsBySymbol?: Readonly<Record<string, number>>
  /** Optional protocol version bound onto risk state strictly for dormant v62+ entries. */
  readonly protocolSchemaVersion?: string
  readonly maximumBuyPriceMicros?: Readonly<Record<string, bigint>>
  readonly minimumSellPriceMicros?: Readonly<Record<string, bigint>>
  readonly entryQuotes?: Readonly<Record<string, EntryQuoteFreshness>>
  readonly executionModel: CycleExecutionModel
  readonly reconciliation: ClosePlanningState
  readonly authorityObservation: ObserveAuthorityObservation
  readonly executionSession: ExecutionSessionBinding
  readonly targetPlan: TargetPlanResult
  readonly snapshotContentHash: string
  readonly executionMarketData?: Pick<ExecutionMarketDataBinding, 'contentHash' | 'observedAt'>
  readonly evaluatedAt: string
  readonly closeOnlyExpiresAt?: string
  readonly protectionClose?: ProtectionCloseBasis
}

export const reduceRiskInputs = (
  input: RiskInputPreparation,
): Result.Result<readonly ShadowDeltaRiskInput[], ObserveDecisionCompositionFailure> =>
  Result.mapError(
    Result.all(
      input.targetPlan.intentTargets.map((target) => {
        const entryQuote = input.closeOnlyExpiresAt === undefined ? input.entryQuotes?.[target.symbol] : undefined
        if (input.closeOnlyExpiresAt === undefined && entryQuote === undefined) {
          return Result.fail(
            compositionFailure(
              'shadow-risk-inputs',
              `entry target ${target.symbol} has no bound pricing quote event time`,
            ),
          )
        }
        const referencePriceMicros = input.targetPlan.targets.find(
          (planned) => planned.symbol === target.symbol,
        )?.referencePriceMicros
        if (referencePriceMicros === undefined) {
          return Result.fail(
            compositionFailure(
              'shadow-risk-inputs',
              `target ${target.symbol} has no bound signal-session reference price`,
            ),
          )
        }
        const referencePrice = BigInt(referencePriceMicros)
        const minimumSellPriceMicros = input.minimumSellPriceMicros?.[target.symbol]
        const maximumBuyPriceMicros = input.maximumBuyPriceMicros?.[target.symbol]
        const targetSlippageBps = input.limitSlippageBpsBySymbol?.[target.symbol] ?? input.limitSlippageBps
        const v62ProtocolSchemaVersion =
          input.closeOnlyExpiresAt === undefined &&
          input.protocolSchemaVersion !== undefined &&
          isJevProtocolV62OrNewer(input.protocolSchemaVersion)
            ? input.protocolSchemaVersion
            : undefined
        return Result.map(
          deriveExecutionIntentPricing({
            symbol: target.symbol,
            side: target.side,
            orderType: target.orderType,
            timeInForce: target.timeInForce,
            quantityAtoms: BigInt(target.quantityAtoms),
            referencePriceMicros: referencePrice,
            limitSlippageBps: BigInt(targetSlippageBps),
            ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
            ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
          }),
          (pricing): ShadowDeltaRiskInput => {
            const state: State = {
              schemaVersion: legacyRiskStateSchemaVersion,
              brokerMode: BrokerMode.Execution,
              account: input.reconciliation.brokerState.account,
              positions: input.reconciliation.brokerState.positions,
              positionsObservedAt: input.reconciliation.brokerState.positionsObservedAt,
              orders: input.reconciliation.brokerState.orders,
              ordersObservedAt: input.reconciliation.brokerState.ordersObservedAt,
              ...(input.reconciliation.brokerState.settledOrderTail === undefined
                ? {}
                : { settledOrderTail: input.reconciliation.brokerState.settledOrderTail }),
              reconciliation: input.reconciliation.brokerState.reconciliation,
              authority: input.authorityObservation.authority,
              authorityObservedAt: input.authorityObservation.observedAt,
              unknownMutationCount: input.reconciliation.riskContext.unknownMutationCount,
              dailyTradedNotionalMicros: input.reconciliation.riskContext.dailyTradedNotionalMicros,
              dayStartEquityMicros: input.reconciliation.riskContext.dayStartEquityMicros,
              peakEquityMicros: input.reconciliation.riskContext.peakEquityMicros,
              accountingHash: input.reconciliation.brokerState.accountingHash,
              marketDataSymbol: target.symbol,
              marketDataHash: input.executionMarketData?.contentHash ?? input.snapshotContentHash,
              ...(input.executionMarketData === undefined
                ? {}
                : { executionMarketDataHash: input.executionMarketData.contentHash }),
              referencePriceMicros: referencePrice.toString(),
              expectedExecutionPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
              marketDataObservedAt: input.executionMarketData?.observedAt ?? input.evaluatedAt,
              ...(entryQuote === undefined ? {} : { entryQuote }),
              ...(input.equityShortEntries?.[target.symbol] === undefined
                ? {}
                : { equityShortEligibility: input.equityShortEntries[target.symbol] }),
              executionSession: input.executionSession,
              reservedBuyingPowerMicros: '0',
              evaluatedAt: input.evaluatedAt,
              ...(input.protectionClose === undefined ? {} : { protectionClose: input.protectionClose }),
              ...(input.closeOnlyExpiresAt === undefined
                ? {}
                : { closeOnly: true as const, closeOnlyExpiresAt: input.closeOnlyExpiresAt }),
              ...(v62ProtocolSchemaVersion === undefined ? {} : { protocolSchemaVersion: v62ProtocolSchemaVersion }),
            }
            return {
              symbol: target.symbol,
              notionalLimitMicros: pricing.notionalLimitMicros.toString(),
              limitPriceMicros: pricing.expectedExecutionPriceMicros.toString(),
              state,
            }
          },
        )
      }),
    ),
    (cause) => compositionFailure('shadow-risk-inputs', 'shadow risk input construction failed', cause),
  )

export const reduceObserveRiskInputs = <R>(
  input: ObserveDecisionInput<R>,
  entryLimitSlippageBps: number,
  facts: ObserveDecisionFacts,
  authorityObservation: ObserveAuthorityObservation,
  executionSession: ExecutionSessionBinding,
  targetPlan: TargetPlanResult,
  snapshotContentHash: string,
  executionMarketData?: Pick<ExecutionMarketDataBinding, 'contentHash' | 'observedAt'>,
  closeOnlyExpiresAt?: string,
  entryQuotes?: Readonly<Record<string, EntryQuoteFreshness>>,
  maximumBuyPriceMicros?: Readonly<Record<string, bigint>>,
  minimumSellPriceMicros?: Readonly<Record<string, bigint>>,
  equityShortEntries?: Readonly<Record<string, EquityShortEligibility>>,
  limitSlippageBpsBySymbol?: Readonly<Record<string, number>>,
  protocolSchemaVersion?: string,
): Result.Result<readonly ShadowDeltaRiskInput[], ObserveDecisionCompositionFailure> =>
  reduceRiskInputs({
    limitSlippageBps: entryLimitSlippageBps,
    ...(limitSlippageBpsBySymbol === undefined ? {} : { limitSlippageBpsBySymbol }),
    ...(protocolSchemaVersion === undefined ? {} : { protocolSchemaVersion }),
    ...(entryQuotes === undefined ? {} : { entryQuotes }),
    ...(maximumBuyPriceMicros === undefined ? {} : { maximumBuyPriceMicros }),
    ...(minimumSellPriceMicros === undefined ? {} : { minimumSellPriceMicros }),
    ...(equityShortEntries === undefined ? {} : { equityShortEntries }),
    executionModel: input.executionModel,
    reconciliation: facts.reconciliation,
    authorityObservation,
    executionSession,
    targetPlan,
    snapshotContentHash,
    ...(executionMarketData === undefined ? {} : { executionMarketData }),
    evaluatedAt: facts.evaluatedAt,
    ...(closeOnlyExpiresAt === undefined ? {} : { closeOnlyExpiresAt }),
  })
