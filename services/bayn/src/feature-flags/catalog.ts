import { Schema } from 'effect'

export const BAYN_FEATURE_FLAG_CATALOG = [
  {
    field: 'xenonTightQuoteUnclampedEntry',
    flagKey: 'bayn_xenon_tight_quote_unclamped_entry_enabled',
    defaultValue: false,
    description: 'Enables unclamped tight-quote entry pricing for Xenon entries.',
  },
  {
    field: 'xenonP2SingleLegPerWindow',
    flagKey: 'bayn_xenon_p2_single_leg_per_window_enabled',
    defaultValue: false,
    description: 'Limits Xenon P2 entries to a single leg per trading window.',
  },
  {
    field: 'xenonStrongRollingGate',
    flagKey: 'bayn_xenon_strong_rolling_gate_enabled',
    defaultValue: false,
    description: 'Enables the strong rolling admission gate for Xenon entries.',
  },
  {
    field: 'xenonRetireRollingEntries',
    flagKey: 'bayn_xenon_retire_rolling_entries_enabled',
    defaultValue: false,
    description: 'Retires rolling Xenon entry paths when enabled.',
  },
  {
    field: 'xenonRollingFirstIntentPerCluster',
    flagKey: 'bayn_xenon_rolling_first_intent_per_cluster_enabled',
    defaultValue: false,
    description: 'Restricts rolling Xenon entries to the first intent per cluster.',
  },
  {
    field: 'xenonRollingConvictionMode',
    flagKey: 'bayn_xenon_rolling_conviction_mode_enabled',
    defaultValue: false,
    description: 'Enables rolling conviction mode for Xenon entry evaluation.',
  },
  {
    field: 'jevEntryEvidenceDriftGuard',
    flagKey: 'bayn_jev_entry_evidence_drift_guard_enabled',
    defaultValue: false,
    description: 'Enables the entry evidence drift guard during Jev entry evaluation.',
  },
  {
    field: 'xenonSessionReentryGate',
    flagKey: 'bayn_xenon_session_reentry_gate_enabled',
    defaultValue: false,
    description: 'Enables the same-session reentry gate for Xenon positions.',
  },
  {
    field: 'xenonWinnerHoldExtension',
    flagKey: 'bayn_xenon_winner_hold_extension_enabled',
    defaultValue: false,
    description: 'Enables winner hold extension for profitable Xenon positions.',
  },
  {
    field: 'xenonMatureGivebackExit',
    flagKey: 'bayn_xenon_mature_giveback_exit_enabled',
    defaultValue: false,
    description: 'Enables mature profit-giveback exits for Xenon positions.',
  },
  {
    field: 'xenonExecutableProfitLock',
    flagKey: 'bayn_xenon_executable_profit_lock_enabled',
    defaultValue: false,
    description: 'Enables executable profit-lock protection for Xenon positions.',
  },
  {
    field: 'xenonRollingCostHurdleGate',
    flagKey: 'bayn_xenon_rolling_cost_hurdle_gate_enabled',
    defaultValue: false,
    description: 'Enables the rolling cost hurdle admission gate for Xenon entries.',
  },
  {
    field: 'xenonV59ContextChartV2',
    flagKey: 'bayn_xenon_v59_context_chart_v2_enabled',
    defaultValue: false,
    description: 'Enables the v59 v2 context chart rendering for Xenon inference.',
  },
] as const

export type BaynFeatureFlagCatalogEntry = (typeof BAYN_FEATURE_FLAG_CATALOG)[number]
export type BaynFeatureFlagKey = BaynFeatureFlagCatalogEntry['flagKey']
export type BaynFeatureFlagField = BaynFeatureFlagCatalogEntry['field']

export interface BaynFeatureFlags {
  readonly xenonTightQuoteUnclampedEntry: boolean
  readonly xenonP2SingleLegPerWindow: boolean
  readonly xenonStrongRollingGate: boolean
  readonly xenonRetireRollingEntries: boolean
  readonly xenonRollingFirstIntentPerCluster: boolean
  readonly xenonRollingConvictionMode: boolean
  readonly jevEntryEvidenceDriftGuard: boolean
  readonly xenonSessionReentryGate: boolean
  readonly xenonWinnerHoldExtension: boolean
  readonly xenonMatureGivebackExit: boolean
  readonly xenonExecutableProfitLock: boolean
  readonly xenonRollingCostHurdleGate: boolean
  readonly xenonV59ContextChartV2: boolean
}

export const BaynFeatureFlagsSchema = Schema.Struct({
  xenonTightQuoteUnclampedEntry: Schema.Boolean,
  xenonP2SingleLegPerWindow: Schema.Boolean,
  xenonStrongRollingGate: Schema.Boolean,
  xenonRetireRollingEntries: Schema.Boolean,
  xenonRollingFirstIntentPerCluster: Schema.Boolean,
  xenonRollingConvictionMode: Schema.Boolean,
  jevEntryEvidenceDriftGuard: Schema.Boolean,
  xenonSessionReentryGate: Schema.Boolean,
  xenonWinnerHoldExtension: Schema.Boolean,
  xenonMatureGivebackExit: Schema.Boolean,
  xenonExecutableProfitLock: Schema.Boolean,
  xenonRollingCostHurdleGate: Schema.Boolean,
  xenonV59ContextChartV2: Schema.Boolean,
})

export const defaultBaynFeatureFlags: BaynFeatureFlags = Object.freeze({
  xenonTightQuoteUnclampedEntry: false,
  xenonP2SingleLegPerWindow: false,
  xenonStrongRollingGate: false,
  xenonRetireRollingEntries: false,
  xenonRollingFirstIntentPerCluster: false,
  xenonRollingConvictionMode: false,
  jevEntryEvidenceDriftGuard: false,
  xenonSessionReentryGate: false,
  xenonWinnerHoldExtension: false,
  xenonMatureGivebackExit: false,
  xenonExecutableProfitLock: false,
  xenonRollingCostHurdleGate: false,
  xenonV59ContextChartV2: false,
})

export const resolveBaynFeatureFlagsOverride = (partial?: Partial<BaynFeatureFlags>): BaynFeatureFlags => {
  if (partial === undefined) return defaultBaynFeatureFlags
  return Object.freeze({
    xenonTightQuoteUnclampedEntry: partial.xenonTightQuoteUnclampedEntry ?? false,
    xenonP2SingleLegPerWindow: partial.xenonP2SingleLegPerWindow ?? false,
    xenonStrongRollingGate: partial.xenonStrongRollingGate ?? false,
    xenonRetireRollingEntries: partial.xenonRetireRollingEntries ?? false,
    xenonRollingFirstIntentPerCluster: partial.xenonRollingFirstIntentPerCluster ?? false,
    xenonRollingConvictionMode: partial.xenonRollingConvictionMode ?? false,
    jevEntryEvidenceDriftGuard: partial.jevEntryEvidenceDriftGuard ?? false,
    xenonSessionReentryGate: partial.xenonSessionReentryGate ?? false,
    xenonWinnerHoldExtension: partial.xenonWinnerHoldExtension ?? false,
    xenonMatureGivebackExit: partial.xenonMatureGivebackExit ?? false,
    xenonExecutableProfitLock: partial.xenonExecutableProfitLock ?? false,
    xenonRollingCostHurdleGate: partial.xenonRollingCostHurdleGate ?? false,
    xenonV59ContextChartV2: partial.xenonV59ContextChartV2 ?? false,
  })
}

export const baynFeatureFlagsFromEvaluations = (values: ReadonlyMap<BaynFeatureFlagKey, boolean>): BaynFeatureFlags =>
  Object.freeze({
    xenonTightQuoteUnclampedEntry: values.get('bayn_xenon_tight_quote_unclamped_entry_enabled') ?? false,
    xenonP2SingleLegPerWindow: values.get('bayn_xenon_p2_single_leg_per_window_enabled') ?? false,
    xenonStrongRollingGate: values.get('bayn_xenon_strong_rolling_gate_enabled') ?? false,
    xenonRetireRollingEntries: values.get('bayn_xenon_retire_rolling_entries_enabled') ?? false,
    xenonRollingFirstIntentPerCluster: values.get('bayn_xenon_rolling_first_intent_per_cluster_enabled') ?? false,
    xenonRollingConvictionMode: values.get('bayn_xenon_rolling_conviction_mode_enabled') ?? false,
    jevEntryEvidenceDriftGuard: values.get('bayn_jev_entry_evidence_drift_guard_enabled') ?? false,
    xenonSessionReentryGate: values.get('bayn_xenon_session_reentry_gate_enabled') ?? false,
    xenonWinnerHoldExtension: values.get('bayn_xenon_winner_hold_extension_enabled') ?? false,
    xenonMatureGivebackExit: values.get('bayn_xenon_mature_giveback_exit_enabled') ?? false,
    xenonExecutableProfitLock: values.get('bayn_xenon_executable_profit_lock_enabled') ?? false,
    xenonRollingCostHurdleGate: values.get('bayn_xenon_rolling_cost_hurdle_gate_enabled') ?? false,
    xenonV59ContextChartV2: values.get('bayn_xenon_v59_context_chart_v2_enabled') ?? false,
  })

export const featureFlagValueFromSnapshot = (flags: BaynFeatureFlags, flagKey: BaynFeatureFlagKey): boolean => {
  switch (flagKey) {
    case 'bayn_xenon_tight_quote_unclamped_entry_enabled':
      return flags.xenonTightQuoteUnclampedEntry
    case 'bayn_xenon_p2_single_leg_per_window_enabled':
      return flags.xenonP2SingleLegPerWindow
    case 'bayn_xenon_strong_rolling_gate_enabled':
      return flags.xenonStrongRollingGate
    case 'bayn_xenon_retire_rolling_entries_enabled':
      return flags.xenonRetireRollingEntries
    case 'bayn_xenon_rolling_first_intent_per_cluster_enabled':
      return flags.xenonRollingFirstIntentPerCluster
    case 'bayn_xenon_rolling_conviction_mode_enabled':
      return flags.xenonRollingConvictionMode
    case 'bayn_jev_entry_evidence_drift_guard_enabled':
      return flags.jevEntryEvidenceDriftGuard
    case 'bayn_xenon_session_reentry_gate_enabled':
      return flags.xenonSessionReentryGate
    case 'bayn_xenon_winner_hold_extension_enabled':
      return flags.xenonWinnerHoldExtension
    case 'bayn_xenon_mature_giveback_exit_enabled':
      return flags.xenonMatureGivebackExit
    case 'bayn_xenon_executable_profit_lock_enabled':
      return flags.xenonExecutableProfitLock
    case 'bayn_xenon_rolling_cost_hurdle_gate_enabled':
      return flags.xenonRollingCostHurdleGate
    case 'bayn_xenon_v59_context_chart_v2_enabled':
      return flags.xenonV59ContextChartV2
  }
}
