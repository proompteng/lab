import { Schema } from 'effect'

export const BAYN_FEATURE_FLAG_CATALOG = [
  {
    field: 'xenonTripleRisk',
    flagKey: 'bayn_xenon_triple_risk_enabled',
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

export type BaynFeatureFlagsSnapshot = {
  readonly [K in BaynFeatureFlagField]: boolean
}

type AdditionalBaynFeatureFlagField = Exclude<BaynFeatureFlagField, 'xenonTripleRisk'>

const optionalBoolean = Schema.optionalKey(Schema.Boolean)

type BaynFeatureFlagsSchemaFields = {
  readonly xenonTripleRisk: typeof Schema.Boolean
} & {
  readonly [K in AdditionalBaynFeatureFlagField]: typeof optionalBoolean
}

const schemaFields = Object.fromEntries(
  BAYN_FEATURE_FLAG_CATALOG.map((entry) => [
    entry.field,
    entry.field === 'xenonTripleRisk' ? Schema.Boolean : optionalBoolean,
  ]),
) as unknown as BaynFeatureFlagsSchemaFields

const ADDITIONAL_FLAG_COUNT = BAYN_FEATURE_FLAG_CATALOG.length - 1

export const BaynFeatureFlagsSchema = Schema.Struct(schemaFields).check(
  Schema.makeFilter(
    (flags) => {
      let presentAdditional = 0
      for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
        if (entry.field === 'xenonTripleRisk') continue
        if (Object.hasOwn(flags, entry.field)) {
          presentAdditional += 1
        }
      }
      return presentAdditional === 0 || presentAdditional === ADDITIONAL_FLAG_COUNT
        ? []
        : [
            {
              path: [],
              issue:
                'BaynFeatureFlags must contain either only xenonTripleRisk (historical #17811 snapshot) or all 10 catalog flags',
            },
          ]
    },
    {
      expected: 'either { xenonTripleRisk } or the complete 10-flag BaynFeatureFlags snapshot',
    },
  ),
)

export type BaynFeatureFlags = typeof BaynFeatureFlagsSchema.Type

const fieldByFlagKey = new Map<BaynFeatureFlagKey, BaynFeatureFlagField>(
  BAYN_FEATURE_FLAG_CATALOG.map((entry) => [entry.flagKey, entry.field]),
)

const buildSnapshot = (read: (entry: BaynFeatureFlagCatalogEntry) => boolean): BaynFeatureFlagsSnapshot => {
  const snapshot: Partial<Record<BaynFeatureFlagField, boolean>> = {}
  for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
    snapshot[entry.field] = read(entry)
  }
  return Object.freeze(snapshot as BaynFeatureFlagsSnapshot)
}

export const defaultBaynFeatureFlags: BaynFeatureFlagsSnapshot = buildSnapshot((entry) => entry.defaultValue)

export const resolveBaynFeatureFlagsOverride = (partial?: Partial<BaynFeatureFlags>): BaynFeatureFlagsSnapshot => {
  if (partial === undefined) return defaultBaynFeatureFlags
  return buildSnapshot((entry) => partial[entry.field] ?? entry.defaultValue)
}

export const baynFeatureFlagsFromEvaluations = (
  values: ReadonlyMap<BaynFeatureFlagKey, boolean>,
): BaynFeatureFlagsSnapshot => buildSnapshot((entry) => values.get(entry.flagKey) ?? entry.defaultValue)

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
