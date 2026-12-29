import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'

import { strictParseOptions } from '../schemas'
import {
  BAYN_FEATURE_FLAG_CATALOG,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
  BaynFeatureFlagsSchema,
  defaultBaynFeatureFlags,
  featureFlagValueFromSnapshot,
  hasEnabledBaynFeatureFlag,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlagField,
  type BaynFeatureFlagKey,
  type BaynFeatureFlags,
} from './catalog'

const FliptFlagSchema = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
  description: Schema.String,
  type: Schema.String,
  enabled: Schema.Boolean,
})

const FliptFeaturesDocumentSchema = Schema.Struct({
  namespace: Schema.String,
  flags: Schema.Array(FliptFlagSchema),
})

const decodeFliptFeaturesDocument = Schema.decodeUnknownResult(FliptFeaturesDocumentSchema, strictParseOptions)

const featuresYamlUrl = new URL(
  '../../../../argocd/applications/feature-flags/gitops/default/features.yaml',
  import.meta.url,
)

const sampleDocument = (enabled: unknown) => ({
  namespace: 'default',
  flags: [
    {
      key: BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
      name: 'Bayn Xenon Triple Risk Enabled',
      description: 'Enables 3x PAPER Xenon strategy sizing and risk budget scaling in Bayn.',
      type: 'BOOLEAN_FLAG_TYPE',
      ...(enabled === undefined ? {} : { enabled }),
    },
  ],
})

const EXPECTED_CATALOG_PAIRS: ReadonlyArray<readonly [BaynFeatureFlagField, BaynFeatureFlagKey]> = [
  ['xenonTripleRisk', 'bayn_xenon_triple_risk_enabled'],
  ['xenonTightQuoteUnclampedEntry', 'bayn_xenon_tight_quote_unclamped_entry_enabled'],
  ['xenonP2SingleLegPerWindow', 'bayn_xenon_p2_single_leg_per_window_enabled'],
  ['xenonStrongRollingGate', 'bayn_xenon_strong_rolling_gate_enabled'],
  ['xenonRetireRollingEntries', 'bayn_xenon_retire_rolling_entries_enabled'],
  ['xenonRollingConvictionMode', 'bayn_xenon_rolling_conviction_mode_enabled'],
  ['jevEntryEvidenceDriftGuard', 'bayn_jev_entry_evidence_drift_guard_enabled'],
  ['xenonSessionReentryGate', 'bayn_xenon_session_reentry_gate_enabled'],
  ['xenonWinnerHoldExtension', 'bayn_xenon_winner_hold_extension_enabled'],
  ['xenonMatureGivebackExit', 'bayn_xenon_mature_giveback_exit_enabled'],
]

const RETIRED_FIELDS = [
  'xenonExecutableProfitLock',
  'xenonV59ContextChartV2',
  'xenonRollingCostHurdleGate',
  'xenonRollingFirstIntentPerCluster',
] as const

const RETIRED_FLAG_KEYS = [
  'bayn_xenon_executable_profit_lock_enabled',
  'bayn_xenon_v59_context_chart_v2_enabled',
  'bayn_xenon_rolling_cost_hurdle_gate_enabled',
  'bayn_xenon_rolling_first_intent_per_cluster_enabled',
] as const

const decodeFlagsStrict = Schema.decodeUnknownResult(BaynFeatureFlagsSchema, strictParseOptions)

describe('Bayn feature flags catalog parity with GitOps Flipt manifest', () => {
  test('catalog defines the exact 10 fail-closed flags matching BaynFeatureFlags schema and excludes 4 retired flags', () => {
    expect(BAYN_FEATURE_FLAG_CATALOG).toHaveLength(10)
    expect(BAYN_FEATURE_FLAG_CATALOG[0]?.flagKey).toBe(BAYN_XENON_TRIPLE_RISK_FLAG_KEY)
    expect(BAYN_FEATURE_FLAG_CATALOG.map((entry) => [entry.field, entry.flagKey] as const)).toEqual(
      EXPECTED_CATALOG_PAIRS,
    )

    const fields: ReadonlyArray<string> = BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.field)
    const keys: ReadonlyArray<string> = BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.flagKey)
    expect(new Set(fields).size).toBe(10)
    expect(new Set(keys).size).toBe(10)

    for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
      expect(entry.defaultValue).toBe(false)
      expect(entry.description.trim().length).toBeGreaterThan(0)
    }

    for (const retiredField of RETIRED_FIELDS) {
      expect(fields).not.toContain(retiredField)
    }
    for (const retiredKey of RETIRED_FLAG_KEYS) {
      expect(keys).not.toContain(retiredKey)
    }

    expect(Object.isFrozen(defaultBaynFeatureFlags)).toBe(true)
    expect(Object.keys(defaultBaynFeatureFlags).sort()).toEqual([...fields].sort())
    for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
      expect(defaultBaynFeatureFlags[entry.field]).toBe(false)
    }
    expect(Schema.is(BaynFeatureFlagsSchema)(defaultBaynFeatureFlags)).toBe(true)
  })

  test('BaynFeatureFlagsSchema strictly decodes full 10-key and legacy #17811 1-key snapshots without injecting keys', () => {
    const fullOff = decodeFlagsStrict(defaultBaynFeatureFlags)
    expect(Result.isSuccess(fullOff)).toBe(true)
    if (Result.isSuccess(fullOff)) {
      expect(Object.keys(fullOff.success).sort()).toEqual(BAYN_FEATURE_FLAG_CATALOG.map((e) => e.field).sort())
      expect(fullOff.success).toEqual(defaultBaynFeatureFlags)
    }

    const mixedSnapshot = resolveBaynFeatureFlagsOverride({
      xenonTripleRisk: true,
      xenonStrongRollingGate: true,
      xenonMatureGivebackExit: true,
    })
    const fullMixed = decodeFlagsStrict(mixedSnapshot)
    expect(Result.isSuccess(fullMixed)).toBe(true)
    if (Result.isSuccess(fullMixed)) {
      expect(fullMixed.success).toEqual(mixedSnapshot)
    }

    for (const legacyValue of [false, true] as const) {
      const legacy = decodeFlagsStrict({ xenonTripleRisk: legacyValue })
      expect(Result.isSuccess(legacy)).toBe(true)
      if (Result.isSuccess(legacy)) {
        expect(Object.keys(legacy.success)).toEqual(['xenonTripleRisk'])
        expect(legacy.success).toEqual({ xenonTripleRisk: legacyValue })
      }
    }

    const invalidShapes: ReadonlyArray<unknown> = [
      {},
      { xenonWinnerHoldExtension: true },
      { xenonTripleRisk: false, xenonWinnerHoldExtension: true },
      { xenonTripleRisk: false, xenonExecutableProfitLock: false },
      { ...defaultBaynFeatureFlags, xenonExecutableProfitLock: false },
      { ...defaultBaynFeatureFlags, xenonV59ContextChartV2: false },
      { ...defaultBaynFeatureFlags, xenonRollingCostHurdleGate: false },
      { ...defaultBaynFeatureFlags, xenonRollingFirstIntentPerCluster: false },
      { ...defaultBaynFeatureFlags, xenonTripleRisk: 'false' },
      { ...defaultBaynFeatureFlags, xenonWinnerHoldExtension: undefined },
      { xenonTripleRisk: false, xenonWinnerHoldExtension: undefined },
    ]
    for (const invalid of invalidShapes) {
      expect(Result.isFailure(decodeFlagsStrict(invalid))).toBe(true)
    }
  })

  test('hasEnabledBaynFeatureFlag and featureFlagValueFromSnapshot support full 10-key and legacy #17811 callsites', () => {
    const legacyOff: BaynFeatureFlags = { xenonTripleRisk: false }
    const legacyOn: BaynFeatureFlags = { xenonTripleRisk: true }

    expect(hasEnabledBaynFeatureFlag(undefined)).toBe(false)
    expect(hasEnabledBaynFeatureFlag(legacyOff)).toBe(false)
    expect(hasEnabledBaynFeatureFlag(legacyOn)).toBe(true)
    expect(hasEnabledBaynFeatureFlag(defaultBaynFeatureFlags)).toBe(false)

    for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
      const expectedLegacy = entry.field === 'xenonTripleRisk'
      expect(featureFlagValueFromSnapshot(legacyOff, entry.flagKey)).toBe(false)
      expect(featureFlagValueFromSnapshot(legacyOn, entry.flagKey)).toBe(expectedLegacy)

      const onlyThisEnabled = resolveBaynFeatureFlagsOverride({ [entry.field]: true })
      expect(hasEnabledBaynFeatureFlag(onlyThisEnabled)).toBe(true)
      expect(featureFlagValueFromSnapshot(onlyThisEnabled, entry.flagKey)).toBe(true)
      for (const other of BAYN_FEATURE_FLAG_CATALOG) {
        if (other.flagKey !== entry.flagKey) {
          expect(featureFlagValueFromSnapshot(onlyThisEnabled, other.flagKey)).toBe(false)
        }
      }
    }
  })

  test('matches argocd/applications/feature-flags/gitops/default/features.yaml bayn_* flags 1-to-1 with valid typed BOOLEAN_FLAG_TYPE state', () => {
    const raw = Bun.YAML.parse(readFileSync(featuresYamlUrl, 'utf8'))
    const decoded = decodeFliptFeaturesDocument(raw)
    expect(Result.isSuccess(decoded)).toBe(true)
    if (Result.isFailure(decoded)) return

    const doc = decoded.success
    expect(doc.namespace).toBe('default')

    const baynGitOpsFlags = doc.flags.filter((flag) => flag.key.startsWith('bayn_'))
    const gitOpsKeys = baynGitOpsFlags.map((flag) => flag.key).sort()
    const catalogKeys = BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.flagKey).sort()

    expect(new Set(gitOpsKeys).size).toBe(gitOpsKeys.length)
    expect(gitOpsKeys).toEqual(catalogKeys)

    for (const retiredKey of RETIRED_FLAG_KEYS) {
      expect(gitOpsKeys).not.toContain(retiredKey)
    }

    for (const flag of baynGitOpsFlags) {
      expect(flag.type, `${flag.key} must have type BOOLEAN_FLAG_TYPE`).toBe('BOOLEAN_FLAG_TYPE')
      expect(flag.name.trim().length, `${flag.key} must have a non-empty name`).toBeGreaterThan(0)
      expect(flag.description.trim().length, `${flag.key} must have a non-empty description`).toBeGreaterThan(0)
      expect(typeof flag.enabled, `${flag.key} must declare an explicit boolean enabled state`).toBe('boolean')
    }
  })

  test('strict decoder accepts either explicit boolean rollout state and rejects non-boolean or missing enabled', () => {
    expect(Result.isSuccess(decodeFliptFeaturesDocument(sampleDocument(false)))).toBe(true)
    expect(Result.isSuccess(decodeFliptFeaturesDocument(sampleDocument(true)))).toBe(true)
    expect(Result.isFailure(decodeFliptFeaturesDocument(sampleDocument('true')))).toBe(true)
    expect(Result.isFailure(decodeFliptFeaturesDocument(sampleDocument(null)))).toBe(true)
    expect(Result.isFailure(decodeFliptFeaturesDocument(sampleDocument(undefined)))).toBe(true)
  })
})
