import { Schema } from 'effect'

export const BAYN_XENON_TRIPLE_RISK_FLAG_KEY = 'bayn_xenon_triple_risk_enabled' as const
export const BAYN_XENON_OBSERVED_RANKING_FLAG_KEY = 'bayn_xenon_observed_ranking_enabled' as const

export const BAYN_FEATURE_FLAG_CATALOG = [
  {
    field: 'xenonTripleRisk',
    flagKey: BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
    defaultValue: false,
    description: 'Enables 3x PAPER Xenon strategy sizing and risk budget scaling in Bayn.',
  },
  {
    field: 'xenonObservedRanking',
    flagKey: BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
    defaultValue: false,
    description: 'Enables V60 PAPER dynamic Xenon symbol selection using observed market data.',
  },
] as const

export type BaynFeatureFlagCatalogEntry = (typeof BAYN_FEATURE_FLAG_CATALOG)[number]
export type BaynFeatureFlagKey = BaynFeatureFlagCatalogEntry['flagKey']
export type BaynFeatureFlagField = BaynFeatureFlagCatalogEntry['field']

const snapshotFields = Object.fromEntries(
  BAYN_FEATURE_FLAG_CATALOG.map(({ field }) => [field, Schema.Boolean]),
) as Record<BaynFeatureFlagField, typeof Schema.Boolean>

export const BaynFeatureFlagsSchema = Schema.Struct(snapshotFields)
export type BaynFeatureFlags = typeof BaynFeatureFlagsSchema.Type

// Pin persisted schemas independently of the mutable Flipt catalog.
// Historical v2 receipts validate the exact 10-field shape with retired switches pinned to false.
// New v3 decisions persist only the two active runtime switches.
export const entryFeatureFlagsV2Version = 'bayn.jev-entry-feature-flags.v2' as const
export const entryFeatureFlagsVersion = 'bayn.jev-entry-feature-flags.v3' as const
export const supportedEntryFeatureFlagsVersions = Object.freeze([
  entryFeatureFlagsV2Version,
  entryFeatureFlagsVersion,
] as const)
export type EntryFeatureFlagsVersion = (typeof supportedEntryFeatureFlagsVersions)[number]

export const RecordedEntryFeatureFlagsV2Schema = Schema.Struct({
  schemaVersion: Schema.Literal(entryFeatureFlagsV2Version),
  xenonTripleRisk: Schema.Boolean,
  xenonTightQuoteUnclampedEntry: Schema.Literal(false),
  xenonP2SingleLegPerWindow: Schema.Literal(false),
  xenonStrongRollingGate: Schema.Literal(false),
  xenonRetireRollingEntries: Schema.Literal(false),
  xenonRollingConvictionMode: Schema.Literal(false),
  jevEntryEvidenceDriftGuard: Schema.Literal(false),
  xenonSessionReentryGate: Schema.Literal(false),
  xenonWinnerHoldExtension: Schema.Literal(false),
  xenonMatureGivebackExit: Schema.Literal(false),
})
export type RecordedEntryFeatureFlagsV2 = typeof RecordedEntryFeatureFlagsV2Schema.Type

const recordedEntryV3Fields = {
  xenonTripleRisk: Schema.Boolean,
  xenonObservedRanking: Schema.Boolean,
} satisfies Record<BaynFeatureFlagField, typeof Schema.Boolean>

export const RecordedEntryFeatureFlagsV3Schema = Schema.Struct({
  schemaVersion: Schema.Literal(entryFeatureFlagsVersion),
  ...recordedEntryV3Fields,
})
export type RecordedEntryFeatureFlagsV3 = typeof RecordedEntryFeatureFlagsV3Schema.Type

export const RecordedEntryFeatureFlagsSchema = Schema.Union([
  RecordedEntryFeatureFlagsV2Schema,
  RecordedEntryFeatureFlagsV3Schema,
])
export type RecordedEntryFeatureFlags = typeof RecordedEntryFeatureFlagsSchema.Type

const fieldByFlagKey = new Map<BaynFeatureFlagKey, BaynFeatureFlagField>(
  BAYN_FEATURE_FLAG_CATALOG.map((entry) => [entry.flagKey, entry.field]),
)

const buildSnapshot = (read: (entry: BaynFeatureFlagCatalogEntry) => boolean): BaynFeatureFlags => {
  const snapshot: Partial<Record<BaynFeatureFlagField, boolean>> = {}
  for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
    snapshot[entry.field] = read(entry)
  }
  return Object.freeze(snapshot as BaynFeatureFlags)
}

export const defaultBaynFeatureFlags: BaynFeatureFlags = buildSnapshot((entry) => entry.defaultValue)

export const resolveBaynFeatureFlagsOverride = (partial?: Partial<BaynFeatureFlags>): BaynFeatureFlags => {
  if (partial === undefined) return defaultBaynFeatureFlags
  return buildSnapshot((entry) => partial[entry.field] ?? entry.defaultValue)
}

export const baynFeatureFlagsFromEvaluations = (values: ReadonlyMap<BaynFeatureFlagKey, boolean>): BaynFeatureFlags =>
  buildSnapshot((entry) => values.get(entry.flagKey) ?? entry.defaultValue)

export const featureFlagValueFromSnapshot = (flags: BaynFeatureFlags, flagKey: BaynFeatureFlagKey): boolean => {
  const field = fieldByFlagKey.get(flagKey)
  if (field === undefined) return false
  return flags[field] === true
}

export const hasEnabledBaynFeatureFlag = (flags: BaynFeatureFlags | undefined): flags is BaynFeatureFlags => {
  if (flags === undefined) return false
  for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
    if (flags[entry.field] === true) return true
  }
  return false
}

export const recordedEntryFeatureFlagsToSnapshot = (recorded: RecordedEntryFeatureFlags): BaynFeatureFlags =>
  recorded.schemaVersion === entryFeatureFlagsV2Version
    ? resolveBaynFeatureFlagsOverride({ xenonTripleRisk: recorded.xenonTripleRisk })
    : resolveBaynFeatureFlagsOverride({
        xenonTripleRisk: recorded.xenonTripleRisk,
        xenonObservedRanking: recorded.xenonObservedRanking,
      })

export const formatRecordedEntryFeatureFlags = (
  flags: BaynFeatureFlags,
  version: EntryFeatureFlagsVersion = entryFeatureFlagsVersion,
): RecordedEntryFeatureFlags =>
  version === entryFeatureFlagsV2Version
    ? Object.freeze({
        schemaVersion: entryFeatureFlagsV2Version,
        xenonTripleRisk: flags.xenonTripleRisk === true,
        xenonTightQuoteUnclampedEntry: false as const,
        xenonP2SingleLegPerWindow: false as const,
        xenonStrongRollingGate: false as const,
        xenonRetireRollingEntries: false as const,
        xenonRollingConvictionMode: false as const,
        jevEntryEvidenceDriftGuard: false as const,
        xenonSessionReentryGate: false as const,
        xenonWinnerHoldExtension: false as const,
        xenonMatureGivebackExit: false as const,
      })
    : Object.freeze({
        schemaVersion: entryFeatureFlagsVersion,
        xenonTripleRisk: flags.xenonTripleRisk === true,
        xenonObservedRanking: flags.xenonObservedRanking === true,
      })
