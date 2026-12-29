import { Schema } from 'effect'

export const BAYN_FEATURE_FLAG_CATALOG = [
  {
    field: 'xenonTripleRisk',
    flagKey: 'bayn_xenon_triple_risk_enabled',
    defaultValue: false,
    description: 'Enables 3x PAPER Xenon strategy sizing and risk budget scaling in Bayn.',
  },
] as const

export type BaynFeatureFlagCatalogEntry = (typeof BAYN_FEATURE_FLAG_CATALOG)[number]
export type BaynFeatureFlagKey = BaynFeatureFlagCatalogEntry['flagKey']
export type BaynFeatureFlagField = BaynFeatureFlagCatalogEntry['field']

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

export const baynFeatureFlagsFromEvaluations = (values: ReadonlyMap<BaynFeatureFlagKey, boolean>): BaynFeatureFlags =>
  Object.freeze({
    xenonTripleRisk: values.get('bayn_xenon_triple_risk_enabled') ?? false,
  })

export const featureFlagValueFromSnapshot = (flags: BaynFeatureFlags, flagKey: BaynFeatureFlagKey): boolean => {
  switch (flagKey) {
    case 'bayn_xenon_triple_risk_enabled':
      return flags.xenonTripleRisk
  }
}

export const hasEnabledBaynFeatureFlag = (flags: BaynFeatureFlags | undefined): flags is BaynFeatureFlags =>
  flags !== undefined && flags.xenonTripleRisk
