import { Schema } from 'effect'

export const BAYN_XENON_TRIPLE_RISK_FLAG_KEY = 'bayn_xenon_triple_risk_enabled' as const

export const BAYN_FEATURE_FLAG_CATALOG = [
  {
    field: 'xenonTripleRisk',
    flagKey: BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
    defaultValue: false,
    description: 'Enables 3x PAPER Xenon strategy sizing and risk budget scaling in Bayn.',
  },
] as const

export type BaynFeatureFlagKey = (typeof BAYN_FEATURE_FLAG_CATALOG)[number]['flagKey']

export interface BaynFeatureFlags {
  readonly xenonTripleRisk: boolean
}

export const BaynFeatureFlagsSchema = Schema.Struct({
  xenonTripleRisk: Schema.Boolean,
})

export const defaultBaynFeatureFlags: BaynFeatureFlags = Object.freeze({
  xenonTripleRisk: false,
})

export const resolveBaynFeatureFlagsOverride = (partial?: Partial<BaynFeatureFlags>): BaynFeatureFlags => {
  if (partial === undefined) return defaultBaynFeatureFlags
  return Object.freeze({
    xenonTripleRisk: partial.xenonTripleRisk ?? false,
  })
}

export const hasEnabledBaynFeatureFlag = (flags: BaynFeatureFlags | undefined): flags is BaynFeatureFlags =>
  flags !== undefined && flags.xenonTripleRisk
