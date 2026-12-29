import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'

import { strictParseOptions } from '../schemas'
import {
  BAYN_FEATURE_FLAG_CATALOG,
  BAYN_XENON_OBSERVED_RANKING_FLAG_KEY,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
  BaynFeatureFlagsSchema,
  RecordedEntryFeatureFlagsSchema,
  defaultBaynFeatureFlags,
  entryFeatureFlagsV2Version,
  entryFeatureFlagsVersion,
  featureFlagValueFromSnapshot,
  formatRecordedEntryFeatureFlags,
  hasEnabledBaynFeatureFlag,
  recordedEntryFeatureFlagsToSnapshot,
  resolveBaynFeatureFlagsOverride,
  type BaynFeatureFlagField,
  type BaynFeatureFlagKey,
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
  ['xenonObservedRanking', 'bayn_xenon_observed_ranking_enabled'],
]

const RETIRED_FIELDS = [
  'xenonExecutableProfitLock',
  'xenonV59ContextChartV2',
  'xenonRollingCostHurdleGate',
  'xenonRollingFirstIntentPerCluster',
  'xenonTightQuoteUnclampedEntry',
  'xenonP2SingleLegPerWindow',
  'xenonStrongRollingGate',
  'xenonRetireRollingEntries',
  'xenonRollingConvictionMode',
  'jevEntryEvidenceDriftGuard',
  'xenonSessionReentryGate',
  'xenonWinnerHoldExtension',
  'xenonMatureGivebackExit',
] as const

const RETIRED_FLAG_KEYS = [
  'bayn_xenon_executable_profit_lock_enabled',
  'bayn_xenon_v59_context_chart_v2_enabled',
  'bayn_xenon_rolling_cost_hurdle_gate_enabled',
  'bayn_xenon_rolling_first_intent_per_cluster_enabled',
  'bayn_xenon_tight_quote_unclamped_entry_enabled',
  'bayn_xenon_p2_single_leg_per_window_enabled',
  'bayn_xenon_strong_rolling_gate_enabled',
  'bayn_xenon_retire_rolling_entries_enabled',
  'bayn_xenon_rolling_conviction_mode_enabled',
  'bayn_jev_entry_evidence_drift_guard_enabled',
  'bayn_xenon_session_reentry_gate_enabled',
  'bayn_xenon_winner_hold_extension_enabled',
  'bayn_xenon_mature_giveback_exit_enabled',
] as const

const decodeFlagsStrict = Schema.decodeUnknownResult(BaynFeatureFlagsSchema, strictParseOptions)
const decodeRecordedFlagsStrict = Schema.decodeUnknownResult(RecordedEntryFeatureFlagsSchema, strictParseOptions)

describe('Bayn feature flags catalog parity with GitOps Flipt manifest', () => {
  test('catalog defines exactly 2 fail-closed flags and excludes all 13 retired flags', () => {
    expect(BAYN_FEATURE_FLAG_CATALOG).toHaveLength(2)
    expect(BAYN_FEATURE_FLAG_CATALOG[0]?.flagKey).toBe(BAYN_XENON_TRIPLE_RISK_FLAG_KEY)
    expect(BAYN_FEATURE_FLAG_CATALOG[1]?.flagKey).toBe(BAYN_XENON_OBSERVED_RANKING_FLAG_KEY)
    expect(BAYN_FEATURE_FLAG_CATALOG.map((entry) => [entry.field, entry.flagKey] as const)).toEqual([
      ...EXPECTED_CATALOG_PAIRS,
    ])

    const fields: ReadonlyArray<string> = BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.field)
    const keys: ReadonlyArray<string> = BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.flagKey)
    expect(new Set(fields).size).toBe(2)
    expect(new Set(keys).size).toBe(2)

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
    expect(Object.keys(defaultBaynFeatureFlags).sort()).toEqual(['xenonObservedRanking', 'xenonTripleRisk'])
    expect(defaultBaynFeatureFlags).toEqual({
      xenonTripleRisk: false,
      xenonObservedRanking: false,
    })
    expect(Schema.is(BaynFeatureFlagsSchema)(defaultBaynFeatureFlags)).toBe(true)
  })

  test('requires one complete, typed 2-field snapshot when any flag is evaluated', () => {
    const fullOff = decodeFlagsStrict(defaultBaynFeatureFlags)
    expect(Result.isSuccess(fullOff)).toBe(true)
    if (Result.isSuccess(fullOff)) {
      expect(Object.keys(fullOff.success).sort()).toEqual(['xenonObservedRanking', 'xenonTripleRisk'])
      expect(fullOff.success).toEqual(defaultBaynFeatureFlags)
    }

    const bothOn = resolveBaynFeatureFlagsOverride({
      xenonTripleRisk: true,
      xenonObservedRanking: true,
    })
    expect(Result.isSuccess(decodeFlagsStrict(bothOn))).toBe(true)

    const invalidShapes: ReadonlyArray<unknown> = [
      { xenonTripleRisk: false },
      { xenonTripleRisk: true },
      { xenonObservedRanking: true },
      {},
      { ...defaultBaynFeatureFlags, xenonWinnerHoldExtension: false },
      { ...defaultBaynFeatureFlags, xenonRollingConvictionMode: false },
      { ...defaultBaynFeatureFlags, xenonTripleRisk: 'false' },
      { ...defaultBaynFeatureFlags, xenonObservedRanking: undefined },
    ]
    for (const invalid of invalidShapes) {
      expect(Result.isFailure(decodeFlagsStrict(invalid))).toBe(true)
    }
  })

  test('isolates the value of each evaluated flag', () => {
    expect(hasEnabledBaynFeatureFlag(undefined)).toBe(false)
    expect(hasEnabledBaynFeatureFlag(defaultBaynFeatureFlags)).toBe(false)

    for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
      expect(featureFlagValueFromSnapshot(defaultBaynFeatureFlags, entry.flagKey)).toBe(false)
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

  test('matches argocd/applications/feature-flags/gitops/default/features.yaml bayn_* flags 1-to-1 with both defaulting false', () => {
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
      expect(flag.enabled, `${flag.key} must default to false until reviewed rollout`).toBe(false)
    }
  })

  test('strict decoder accepts either explicit boolean rollout state and rejects non-boolean or missing enabled', () => {
    expect(Result.isSuccess(decodeFliptFeaturesDocument(sampleDocument(false)))).toBe(true)
    expect(Result.isSuccess(decodeFliptFeaturesDocument(sampleDocument(true)))).toBe(true)
    expect(Result.isFailure(decodeFliptFeaturesDocument(sampleDocument('true')))).toBe(true)
    expect(Result.isFailure(decodeFliptFeaturesDocument(sampleDocument(null)))).toBe(true)
    expect(Result.isFailure(decodeFliptFeaturesDocument(sampleDocument(undefined)))).toBe(true)
  })

  test('RecordedEntryFeatureFlagsSchema validates minimal 2-field v3 and immutable 10-field v2 (retired flags false)', () => {
    const v2RetiredFields = [
      'xenonTightQuoteUnclampedEntry',
      'xenonP2SingleLegPerWindow',
      'xenonStrongRollingGate',
      'xenonRetireRollingEntries',
      'xenonRollingConvictionMode',
      'jevEntryEvidenceDriftGuard',
      'xenonSessionReentryGate',
      'xenonWinnerHoldExtension',
      'xenonMatureGivebackExit',
    ] as const
    const v2TripleOn = {
      schemaVersion: entryFeatureFlagsV2Version,
      xenonTripleRisk: true,
      xenonTightQuoteUnclampedEntry: false,
      xenonP2SingleLegPerWindow: false,
      xenonStrongRollingGate: false,
      xenonRetireRollingEntries: false,
      xenonRollingConvictionMode: false,
      jevEntryEvidenceDriftGuard: false,
      xenonSessionReentryGate: false,
      xenonWinnerHoldExtension: false,
      xenonMatureGivebackExit: false,
    }
    expect(entryFeatureFlagsV2Version).toBe('bayn.jev-entry-feature-flags.v2')
    expect(entryFeatureFlagsVersion).toBe('bayn.jev-entry-feature-flags.v3')

    const decodedV2 = decodeRecordedFlagsStrict(v2TripleOn)
    expect(Result.isSuccess(decodedV2)).toBe(true)
    if (Result.isSuccess(decodedV2)) {
      expect(decodedV2.success).toEqual(v2TripleOn)
      expect('xenonObservedRanking' in decodedV2.success).toBe(false)
      expect(recordedEntryFeatureFlagsToSnapshot(decodedV2.success)).toEqual({
        xenonTripleRisk: true,
        xenonObservedRanking: false,
      })
    }

    const rankingFlags = resolveBaynFeatureFlagsOverride({ xenonObservedRanking: true })
    const v3RankingOn = formatRecordedEntryFeatureFlags(rankingFlags)
    const v3TripleOn = formatRecordedEntryFeatureFlags(resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }))
    expect(Object.keys(v3RankingOn).sort()).toEqual(['schemaVersion', 'xenonObservedRanking', 'xenonTripleRisk'])
    expect(v3RankingOn).toEqual({
      schemaVersion: 'bayn.jev-entry-feature-flags.v3',
      xenonTripleRisk: false,
      xenonObservedRanking: true,
    })
    expect(v3TripleOn).toEqual({
      schemaVersion: 'bayn.jev-entry-feature-flags.v3',
      xenonTripleRisk: true,
      xenonObservedRanking: false,
    })
    expect(
      formatRecordedEntryFeatureFlags(
        resolveBaynFeatureFlagsOverride({ xenonTripleRisk: true }),
        entryFeatureFlagsV2Version,
      ),
    ).toEqual(v2TripleOn)

    for (const validV3 of [v3RankingOn, v3TripleOn]) {
      const decodedV3 = decodeRecordedFlagsStrict(validV3)
      expect(Result.isSuccess(decodedV3)).toBe(true)
      if (Result.isSuccess(decodedV3)) {
        expect(decodedV3.success).toEqual(validV3)
        expect(recordedEntryFeatureFlagsToSnapshot(decodedV3.success)).toEqual({
          xenonTripleRisk: validV3.xenonTripleRisk,
          xenonObservedRanking: validV3.schemaVersion === entryFeatureFlagsVersion && validV3.xenonObservedRanking,
        })
      }
    }

    const invalidRecorded: ReadonlyArray<unknown> = [
      // Forged v2 with any retired flag set to true
      ...v2RetiredFields.map((field) => ({ ...v2TripleOn, [field]: true })),
      // v2 with excess xenonObservedRanking property
      { ...v2TripleOn, xenonObservedRanking: false },
      { ...v2TripleOn, xenonObservedRanking: true },
      // v3 with fake/retired fields
      ...v2RetiredFields.map((field) => ({ ...v3TripleOn, [field]: false })),
      // v3 missing either required field
      { schemaVersion: entryFeatureFlagsVersion, xenonTripleRisk: true },
      { schemaVersion: entryFeatureFlagsVersion, xenonObservedRanking: true },
      // Wrong types / versions / unversioned
      { ...v3RankingOn, xenonObservedRanking: 'true' },
      { ...v3RankingOn, xenonTripleRisk: 'false' },
      { ...v3RankingOn, xenonObservedRanking: undefined },
      { ...v2TripleOn, schemaVersion: 'bayn.jev-entry-feature-flags.v1' },
      { ...v3RankingOn, schemaVersion: 'bayn.jev-entry-feature-flags.v4' },
      { ...v3RankingOn, schemaVersion: 'unknown' },
      rankingFlags,
      { xenonObservedRanking: true },
    ]
    for (const invalid of invalidRecorded) {
      expect(Result.isFailure(decodeRecordedFlagsStrict(invalid))).toBe(true)
    }
  })
})
