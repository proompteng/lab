import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Result, Schema } from 'effect'

import { strictParseOptions } from '../schemas'
import {
  BAYN_FEATURE_FLAG_CATALOG,
  BAYN_XENON_TRIPLE_RISK_FLAG_KEY,
  BaynFeatureFlagsSchema,
  defaultBaynFeatureFlags,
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

describe('Bayn feature flags catalog parity with GitOps Flipt manifest', () => {
  test('catalog defines the single fail-closed bayn_xenon_triple_risk_enabled flag matching BaynFeatureFlags schema', () => {
    expect(BAYN_FEATURE_FLAG_CATALOG).toHaveLength(1)
    expect(BAYN_FEATURE_FLAG_CATALOG[0]?.field).toBe('xenonTripleRisk')
    expect(BAYN_FEATURE_FLAG_CATALOG[0]?.flagKey).toBe(BAYN_XENON_TRIPLE_RISK_FLAG_KEY)
    expect(BAYN_FEATURE_FLAG_CATALOG[0]?.defaultValue).toBe(false)
    expect(Schema.is(BaynFeatureFlagsSchema)(defaultBaynFeatureFlags)).toBe(true)
    expect(defaultBaynFeatureFlags).toEqual({ xenonTripleRisk: false })
  })

  test('matches argocd/applications/feature-flags/gitops/default/features.yaml bayn_* flags 1-to-1 with BOOLEAN_FLAG_TYPE and strict boolean enabled', () => {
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

    for (const flag of baynGitOpsFlags) {
      expect(flag.type, `${flag.key} must have type BOOLEAN_FLAG_TYPE`).toBe('BOOLEAN_FLAG_TYPE')
      expect(typeof flag.enabled, `${flag.key} must have an explicit boolean enabled state`).toBe('boolean')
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
