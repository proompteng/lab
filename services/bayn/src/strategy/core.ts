import type { Result } from 'effect'

import type { BaynFeatureFlags } from '../feature-flags/catalog'
import type { SessionReentrySourceOptions } from '../jev/session-reentry-policy'

/** A concrete strategy closes this to its finite tagged decision-failure union. */
export interface StrategyDecisionFailure {
  readonly _tag: string
}

/** The common output consumed by later portfolio planning stages. */
export interface TargetPortfolio {
  readonly targetWeights: Readonly<Record<string, number>>
}

/** Inputs verified by the caller before a pure strategy decision is requested. */
export interface VerifiedStrategyContext<TMarket> extends SessionReentrySourceOptions {
  readonly market: TMarket
  readonly featureFlags?: BaynFeatureFlags
}

/** Pure strategy identity and decision boundary shared by development and runtimes. */
export interface StrategyDefinition<
  TMarket,
  TFailure extends StrategyDecisionFailure,
  TTarget extends TargetPortfolio,
  TParameters,
> {
  readonly name: string
  /** Maximum lifetime of positions produced by this strategy. */
  readonly holdingPeriod: 'INTRADAY' | 'MULTI_SESSION'
  readonly parameters: TParameters
  readonly decide: (context: VerifiedStrategyContext<TMarket>) => Result.Result<TTarget, TFailure>
}
