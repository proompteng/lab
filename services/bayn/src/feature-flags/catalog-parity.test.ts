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
  test('catalog defines 13 unique fail-closed boolean flags matching BaynFeatureFlags schema', () => {
    expect(BAYN_FEATURE_FLAG_CATALOG).toHaveLength(13)
    const keys = BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.flagKey)
    const fields = BAYN_FEATURE_FLAG_CATALOG.map((entry) => entry.field)
    expect(new Set(keys).size).toBe(13)
    expect(new Set(fields).size).toBe(13)
    expect(Schema.is(BaynFeatureFlagsSchema)(defaultBaynFeatureFlags)).toBe(true)
    for (const entry of BAYN_FEATURE_FLAG_CATALOG) {
      expect(entry.flagKey.startsWith('bayn_')).toBe(true)
      expect(entry.defaultValue).toBe(false)
      expect(defaultBaynFeatureFlags[entry.field]).toBe(false)
    }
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
