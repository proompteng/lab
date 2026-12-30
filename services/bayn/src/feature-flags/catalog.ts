import { Schema } from 'effect'

export const BAYN_XENON_TRIPLE_RISK_FLAG_KEY = 'bayn_xenon_triple_risk_enabled' as const
export const BAYN_XENON_OBSERVED_RANKING_FLAG_KEY = 'bayn_xenon_observed_ranking_enabled' as const

export const BAYN_FEATURE_FLAG_CATALOG = [
  {
    field: 'xenonObservedRanking',
    flagKey: BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
    defaultValue: false,
    description: 'Enables V60 PAPER dynamic Xenon symbol selection using observed market data.',
  },
] as const

export type BaynFeatureFlagCatalogEntry = (typeof BAYN_FEATURE_FLAG_CATALOG)[number]
export type BaynFeatureFlagKey = BaynFeatureFlagCatalogEntry['flagKey']
export type BaynFeatureFlagField = 'xenonTripleRisk' | 'xenonObservedRanking'

// Pin snapshot and persisted schemas independently of the runtime Flipt catalog.
// xenonTripleRisk remains on v3 records so historical 1x/3x receipts replay identically.
export const BaynFeatureFlagsSchema = Schema.Struct({
  xenonTripleRisk: Schema.Boolean,
  xenonObservedRanking: Schema.Boolean,
})
export type BaynFeatureFlags = typeof BaynFeatureFlagsSchema.Type

export const entryFeatureFlagsVersion = 'bayn.jev-entry-feature-flags.v3' as const

const recordedEntryV3Fields = {
  xenonTripleRisk: Schema.Boolean,
  xenonObservedRanking: Schema.Boolean,
} satisfies Record<BaynFeatureFlagField, typeof Schema.Boolean>

export const RecordedEntryFeatureFlagsSchema = Schema.Struct({
  schemaVersion: Schema.Literal(entryFeatureFlagsVersion),
  ...recordedEntryV3Fields,
})
export type RecordedEntryFeatureFlags = typeof RecordedEntryFeatureFlagsSchema.Type

const fieldByFlagKey = new Map<BaynFeatureFlagKey, BaynFeatureFlagField>(
  BAYN_FEATURE_FLAG_CATALOG.map((entry) => [entry.flagKey, entry.field]),
)

export const defaultBaynFeatureFlags: BaynFeatureFlags = Object.freeze({
  xenonTripleRisk: false,
  xenonObservedRanking: false,
})

export const resolveBaynFeatureFlagsOverride = (partial?: Partial<BaynFeatureFlags>): BaynFeatureFlags => {
  if (partial === undefined) return defaultBaynFeatureFlags
  return Object.freeze({
    xenonTripleRisk: partial.xenonTripleRisk ?? false,
    xenonObservedRanking: partial.xenonObservedRanking ?? false,
  })
}

export const baynFeatureFlagsFromEvaluations = (values: ReadonlyMap<BaynFeatureFlagKey, boolean>): BaynFeatureFlags =>
  Object.freeze({
    xenonTripleRisk: false,
    xenonObservedRanking: values.get(BAYN_XENON_OBSERVED_RANKING_FLAG_KEY) ?? false,
  })

export const featureFlagValueFromSnapshot = (flags: BaynFeatureFlags, flagKey: BaynFeatureFlagKey): boolean => {
  const field = fieldByFlagKey.get(flagKey)
  if (field === undefined) return false
  return flags[field] === true
}

export const hasEnabledBaynFeatureFlag = (flags: BaynFeatureFlags | undefined): flags is BaynFeatureFlags =>
  flags !== undefined && (flags.xenonTripleRisk === true || flags.xenonObservedRanking === true)

export const recordedEntryFeatureFlagsToSnapshot = (recorded: RecordedEntryFeatureFlags): BaynFeatureFlags =>
  resolveBaynFeatureFlagsOverride({
    xenonTripleRisk: recorded.xenonTripleRisk,
    xenonObservedRanking: recorded.xenonObservedRanking,
  })

export const formatRecordedEntryFeatureFlags = (flags: BaynFeatureFlags): RecordedEntryFeatureFlags =>
  Object.freeze({
    schemaVersion: entryFeatureFlagsVersion,
    xenonTripleRisk: flags.xenonTripleRisk === true,
    xenonObservedRanking: flags.xenonObservedRanking === true,
  })
