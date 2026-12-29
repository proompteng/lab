import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Schema } from 'effect'

import { BAYN_FEATURE_FLAG_CATALOG, BaynFeatureFlagsSchema, defaultBaynFeatureFlags } from './catalog'

const FliptFlagSchema = Schema.Struct({
  key: Schema.String,
  type: Schema.String,
  enabled: Schema.Boolean,
})

const FliptFeaturesDocumentSchema = Schema.Struct({
  namespace: Schema.String,
  flags: Schema.Array(FliptFlagSchema),
})

const featuresYamlUrl = new URL(
  '../../../../argocd/applications/feature-flags/gitops/default/features.yaml',
  import.meta.url,
)

describe('Bayn feature flags catalog parity with GitOps Flipt manifest', () => {
  test('catalog defines the single fail-closed bayn_xenon_triple_risk_enabled flag matching BaynFeatureFlags schema', () => {
    expect(BAYN_FEATURE_FLAG_CATALOG).toHaveLength(1)
    expect(BAYN_FEATURE_FLAG_CATALOG[0]?.field).toBe('xenonTripleRisk')
    expect(BAYN_FEATURE_FLAG_CATALOG[0]?.flagKey).toBe('bayn_xenon_triple_risk_enabled')
    expect(BAYN_FEATURE_FLAG_CATALOG[0]?.defaultValue).toBe(false)
    expect(Schema.is(BaynFeatureFlagsSchema)(defaultBaynFeatureFlags)).toBe(true)
    expect(defaultBaynFeatureFlags).toEqual({ xenonTripleRisk: false })
  })

  test('matches argocd/applications/feature-flags/gitops/default/features.yaml bayn_* flags 1-to-1 with BOOLEAN_FLAG_TYPE and enabled: false', () => {
    const raw = Bun.YAML.parse(readFileSync(featuresYamlUrl, 'utf8'))
    const doc = Schema.decodeUnknownSync(FliptFeaturesDocumentSchema)(raw)

    expect(doc.namespace).toBe('default')

    const baynGitOpsFlags = doc.flags.filter((flag) => flag.key.startsWith('bayn_'))
    const gitOpsKeys = baynGitOpsFlags.map((flag) => flag.key).sort()
    const catalogKeys = BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.flagKey).sort()

    expect(new Set(gitOpsKeys).size).toBe(gitOpsKeys.length)
    expect(gitOpsKeys).toEqual(catalogKeys)

    for (const flag of baynGitOpsFlags) {
      expect(flag.type, `${flag.key} must have type BOOLEAN_FLAG_TYPE`).toBe('BOOLEAN_FLAG_TYPE')
      expect(flag.enabled, `${flag.key} must default to enabled: false`).toBe(false)
    }
  })
})
