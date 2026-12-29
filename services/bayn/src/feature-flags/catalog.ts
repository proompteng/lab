import { Schema } from 'effect'

export const BAYN_XENON_TRIPLE_RISK_FLAG_KEY = 'bayn_xenon_triple_risk_enabled' as const

export const BAYN_FEATURE_FLAG_CATALOG = [
  {
    field: 'xenonTripleRisk',
    flagKey: BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
    defaultValue: false,
    description: 'Enables 3x PAPER Xenon strategy sizing and risk budget scaling in Bayn.',
  },
  {
    field: 'xenonTightQuoteUnclampedEntry',
    flagKey: 'bayn_xenon_tight_quote_unclamped_entry_enabled',
    defaultValue: false,
    description:
      'Preserves full 10bp entry limit offset and touch-anchored grace anti-chase on tight IEX spreads (<= 5bp) in Xenon v59.',
  },
  {
    field: 'xenonP2SingleLegPerWindow',
    flagKey: 'bayn_xenon_p2_single_leg_per_window_enabled',
    defaultValue: false,
    description: 'Caps rolling P2_MID Xenon windows to at most one unhedged leg per window (SINGLE_LEG_PER_WINDOW).',
  },
  {
    field: 'xenonStrongRollingGate',
    flagKey: 'bayn_xenon_strong_rolling_gate_enabled',
    defaultValue: false,
    description:
      'Gates rolling P2_MID Xenon entries to at most 1 basket/session, signal minute <= 240, and |rqBps| >= max(30, 0.25 * benchmarkAtr10Bps).',
  },
  {
    field: 'xenonRetireRollingEntries',
    flagKey: 'bayn_xenon_retire_rolling_entries_enabled',
    defaultValue: false,
    description:
      'Disables all rolling P2_MID Xenon entries (maxP2BasketsPerSession: 0) while preserving opening F1/F3 sleeves.',
  },
  {
    field: 'xenonRollingConvictionMode',
    flagKey: 'bayn_xenon_rolling_conviction_mode_enabled',
    defaultValue: false,
    description: 'Evaluates rolling P2_MID Xenon legs in CONVICTION Jev admission mode instead of VETO_ONLY.',
  },
  {
    field: 'jevEntryEvidenceDriftGuard',
    flagKey: 'bayn_jev_entry_evidence_drift_guard_enabled',
    defaultValue: false,
    description:
      'Enforces spread-immune <= 10bp chase drift and P2_MID post-observation and signal-bar reversal invalidation in compileJevEntry.',
  },
  {
    field: 'xenonSessionReentryGate',
    flagKey: 'bayn_xenon_session_reentry_gate_enabled',
    defaultValue: false,
    description:
      'Enforces POST_WIN_SAME_ONLY_AND_MAX_2 post-exit session re-entry gating on same-day symbol re-entries.',
  },
  {
    field: 'xenonWinnerHoldExtension',
    flagKey: 'bayn_xenon_winner_hold_extension_enabled',
    defaultValue: false,
    description:
      'Extends profitable directional Xenon positions (F1_DIR, P2_MID) past nominal max-hold to session flatten while keeping protective stops.',
  },
  {
    field: 'xenonMatureGivebackExit',
    flagKey: 'bayn_xenon_mature_giveback_exit_enabled',
    defaultValue: false,
    description:
      'Exits mature directional Xenon positions (hold >= 75m, peak bar close >= 50bp) when completed-bar close gives back >= 50% of peak gain.',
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

// Pin the persisted fields independently of the mutable Flipt catalog. Adding a
// switch requires an explicit decision about the version of the replay contract.
export const entryFeatureFlagsVersion = 'bayn.jev-entry-feature-flags.v2' as const
const recordedEntryFields = {
  xenonTripleRisk: Schema.Boolean,
  xenonTightQuoteUnclampedEntry: Schema.Boolean,
  xenonP2SingleLegPerWindow: Schema.Boolean,
  xenonStrongRollingGate: Schema.Boolean,
  xenonRetireRollingEntries: Schema.Boolean,
  xenonRollingConvictionMode: Schema.Boolean,
  jevEntryEvidenceDriftGuard: Schema.Boolean,
  xenonSessionReentryGate: Schema.Boolean,
  xenonWinnerHoldExtension: Schema.Boolean,
  xenonMatureGivebackExit: Schema.Boolean,
} satisfies Record<BaynFeatureFlagField, typeof Schema.Boolean>

export const RecordedEntryFeatureFlagsSchema = Schema.Struct({
  schemaVersion: Schema.Literal(entryFeatureFlagsVersion),
  ...recordedEntryFields,
})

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
