import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, test } from 'bun:test'
import YAML from 'yaml'
import { z } from 'zod'

const repoRoot = resolve(import.meta.dir, '../../../../..')
const readRepoFile = (relativePath: string): string => readFileSync(resolve(repoRoot, relativePath), 'utf8')

const EnvEntrySchema = z.object({
  name: z.string(),
  value: z.string().optional(),
})

const WorkloadManifestSchema = z.object({
  kind: z.string(),
  metadata: z.object({
    name: z.string(),
  }),
  spec: z.object({
    template: z.object({
      spec: z.object({
        containers: z
          .array(
            z.object({
              name: z.string(),
              env: z.array(EnvEntrySchema),
            }),
          )
          .min(1),
      }),
    }),
  }),
})

const NetworkPolicyPeerSchema = z.object({
  namespaceSelector: z
    .object({
      matchLabels: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
  podSelector: z
    .object({
      matchLabels: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
})

const NetworkPolicyEgressRuleSchema = z.object({
  to: z.array(NetworkPolicyPeerSchema).optional(),
  ports: z
    .array(
      z.object({
        port: z.union([z.number(), z.string()]),
        protocol: z.string().optional(),
      }),
    )
    .optional(),
})

const NetworkPolicySchema = z.object({
  kind: z.literal('NetworkPolicy'),
  metadata: z.object({
    name: z.string(),
  }),
  spec: z.object({
    podSelector: z.object({
      matchLabels: z.record(z.string(), z.string()).optional(),
    }),
    policyTypes: z.array(z.string()),
    egress: z.array(NetworkPolicyEgressRuleSchema).optional(),
  }),
})

const FeatureFlagSchema = z.object({
  key: z.string(),
  name: z.string(),
  description: z.string(),
  type: z.string(),
  enabled: z.boolean(),
})

const FeaturesCatalogSchema = z.object({
  namespace: z.string(),
  flags: z.array(FeatureFlagSchema),
})

const FliptValuesSchema = z.object({
  fullnameOverride: z.string(),
  service: z.object({
    httpPort: z.number(),
  }),
})

const EXPECTED_FLIPT_URL = 'http://feature-flags.feature-flags.svc.cluster.local:8013'
const EXPECTED_FLIPT_CONTAINER_PORT = 8080

const EXPECTED_BAYN_FLAGS = [
  {
    key: 'bayn_xenon_triple_risk_enabled',
    name: 'Bayn Xenon Triple Risk Enabled',
    description: 'Enables 3x PAPER Xenon strategy sizing and risk budget scaling in Bayn.',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_xenon_tight_quote_unclamped_entry_enabled',
    name: 'Bayn Xenon Tight Quote Unclamped Entry',
    description:
      'Preserves full 10bp entry limit offset and touch-anchored grace anti-chase on tight IEX spreads (<= 5bp) in Xenon v59.',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_xenon_p2_single_leg_per_window_enabled',
    name: 'Bayn Xenon P2 Single Leg Per Window',
    description: 'Caps rolling P2_MID Xenon windows to at most one unhedged leg per window (SINGLE_LEG_PER_WINDOW).',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_xenon_strong_rolling_gate_enabled',
    name: 'Bayn Xenon Strong Rolling Gate',
    description:
      'Gates rolling P2_MID Xenon entries to at most 1 basket/session, signal minute <= 240, and |rqBps| >= max(30, 0.25 * benchmarkAtr10Bps).',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_xenon_retire_rolling_entries_enabled',
    name: 'Bayn Xenon Retire Rolling Entries',
    description:
      'Disables all rolling P2_MID Xenon entries (maxP2BasketsPerSession: 0) while preserving opening F1/F3 sleeves.',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_xenon_rolling_conviction_mode_enabled',
    name: 'Bayn Xenon Rolling Conviction Mode',
    description: 'Evaluates rolling P2_MID Xenon legs in CONVICTION Jev admission mode instead of VETO_ONLY.',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_jev_entry_evidence_drift_guard_enabled',
    name: 'Bayn Jev Entry Evidence Drift Guard',
    description:
      'Enforces spread-immune <= 10bp chase drift and P2_MID post-observation and signal-bar reversal invalidation in compileJevEntry.',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_xenon_session_reentry_gate_enabled',
    name: 'Bayn Xenon Session Reentry Gate',
    description:
      'Enforces POST_WIN_SAME_ONLY_AND_MAX_2 post-exit session re-entry gating on same-day symbol re-entries.',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_xenon_winner_hold_extension_enabled',
    name: 'Bayn Xenon Winner Hold Extension',
    description:
      'Extends profitable directional Xenon positions (F1_DIR, P2_MID) past nominal max-hold to session flatten while keeping protective stops.',
    type: 'BOOLEAN_FLAG_TYPE',
  },
  {
    key: 'bayn_xenon_mature_giveback_exit_enabled',
    name: 'Bayn Xenon Mature Giveback Exit',
    description:
      'Exits mature directional Xenon positions (hold >= 75m, peak bar close >= 50bp) when completed-bar close gives back >= 50% of peak gain.',
    type: 'BOOLEAN_FLAG_TYPE',
  },
] as const

const RETIRED_BAYN_FLAG_KEYS = [
  'bayn_xenon_executable_profit_lock_enabled',
  'bayn_xenon_v59_context_chart_v2_enabled',
  'bayn_xenon_rolling_cost_hurdle_gate_enabled',
  'bayn_xenon_rolling_first_intent_per_cluster_enabled',
] as const

const parseEnvMap = (manifestPath: string): Map<string, string | undefined> => {
  const workload = WorkloadManifestSchema.parse(YAML.parse(readRepoFile(manifestPath)))
  const container = workload.spec.template.spec.containers[0]
  const env = new Map<string, string | undefined>()
  for (const entry of container.env) {
    if (entry.name.startsWith('BAYN_FEATURE_FLAGS_')) {
      expect(env.has(entry.name), `duplicate ${entry.name} in ${manifestPath}`).toBe(false)
      env.set(entry.name, entry.value)
    }
  }
  return env
}

const parseNetworkPolicies = (manifestPath: string) =>
  YAML.parseAllDocuments(readRepoFile(manifestPath)).map((document) => NetworkPolicySchema.parse(document.toJSON()))

describe('Bayn Flipt feature-flags GitOps contract', () => {
  test('deployment and execution-controller configure cluster Flipt v2 client env vars', () => {
    const fliptValues = FliptValuesSchema.parse(
      YAML.parse(readRepoFile('argocd/applications/feature-flags/flipt-values.yaml')),
    )
    expect(fliptValues.fullnameOverride).toBe('feature-flags')
    expect(fliptValues.service.httpPort).toBe(8013)

    const expectedWorkloads = [
      { path: 'argocd/applications/bayn/deployment.yaml', entityId: 'bayn' },
      { path: 'argocd/applications/bayn/execution-controller.yaml', entityId: 'bayn-execution-controller' },
    ] as const

    for (const { path, entityId } of expectedWorkloads) {
      const env = parseEnvMap(path)
      expect(Object.fromEntries(env)).toEqual({
        BAYN_FEATURE_FLAGS_ENABLED: 'true',
        BAYN_FEATURE_FLAGS_URL: EXPECTED_FLIPT_URL,
        BAYN_FEATURE_FLAGS_TIMEOUT_MS: '500',
        BAYN_FEATURE_FLAGS_NAMESPACE: 'default',
        BAYN_FEATURE_FLAGS_ENTITY_ID: entityId,
        BAYN_FEATURE_FLAGS_CACHE_TTL_MS: '15000',
      })
    }
  })

  test('bayn and bayn-execution-controller NetworkPolicies allow least-privilege egress to Flipt containerPort 8080', () => {
    const expectedFliptRule = {
      to: [
        {
          namespaceSelector: {
            matchLabels: {
              'kubernetes.io/metadata.name': 'feature-flags',
            },
          },
          podSelector: {
            matchLabels: {
              'app.kubernetes.io/instance': 'feature-flags',
              'app.kubernetes.io/name': 'flipt-v2',
            },
          },
        },
      ],
      ports: [{ port: EXPECTED_FLIPT_CONTAINER_PORT, protocol: 'TCP' }],
    }

    const targets = [
      { path: 'argocd/applications/bayn/networkpolicy.yaml', policyName: 'bayn' },
      {
        path: 'argocd/applications/bayn/execution-controller-networkpolicy.yaml',
        policyName: 'bayn-execution-controller',
      },
    ] as const

    for (const { path, policyName } of targets) {
      const policies = parseNetworkPolicies(path)
      const policy = policies.find((candidate) => candidate.metadata.name === policyName)
      expect(policy, `${policyName} NetworkPolicy missing in ${path}`).toBeDefined()
      const egress = policy?.spec.egress ?? []
      const featureFlagRules = egress.filter((rule) =>
        (rule.to ?? []).some(
          (peer) => peer.namespaceSelector?.matchLabels?.['kubernetes.io/metadata.name'] === 'feature-flags',
        ),
      )
      expect(featureFlagRules).toEqual([expectedFliptRule])
    }
  })

  test('Flipt GitOps catalog registers the exact 10 retained bayn_* boolean flags with valid explicit boolean states', () => {
    const catalog = FeaturesCatalogSchema.parse(
      YAML.parse(
        readFileSync(resolve(repoRoot, 'argocd/applications/feature-flags/gitops/default/features.yaml'), 'utf8'),
      ),
    )
    expect(catalog.namespace).toBe('default')

    const allKeys = catalog.flags.map((flag) => flag.key)
    expect(new Set(allKeys).size).toBe(allKeys.length)

    for (const retiredKey of RETIRED_BAYN_FLAG_KEYS) {
      expect(allKeys).not.toContain(retiredKey)
    }

    const baynFlags = catalog.flags.filter((flag) => flag.key.startsWith('bayn_'))
    expect(baynFlags).toHaveLength(10)
    expect(
      baynFlags.map(({ key, name, description, type }) => ({
        key,
        name,
        description,
        type,
      })),
    ).toEqual([...EXPECTED_BAYN_FLAGS])
    for (const flag of baynFlags) {
      expect(typeof flag.enabled, `${flag.key} must declare an explicit boolean enabled state`).toBe('boolean')
    }
  })

  test('FeaturesCatalogSchema accepts both boolean rollout states and rejects non-boolean or missing enabled', () => {
    const buildCatalog = (enabled: unknown) => ({
      namespace: 'default',
      flags: [
        {
          ...EXPECTED_BAYN_FLAGS[0],
          ...(enabled === undefined ? {} : { enabled }),
        },
      ],
    })

    expect(FeaturesCatalogSchema.safeParse(buildCatalog(false)).success).toBe(true)
    expect(FeaturesCatalogSchema.safeParse(buildCatalog(true)).success).toBe(true)
    expect(FeaturesCatalogSchema.safeParse(buildCatalog('true')).success).toBe(false)
    expect(FeaturesCatalogSchema.safeParse(buildCatalog(null)).success).toBe(false)
    expect(FeaturesCatalogSchema.safeParse(buildCatalog(undefined)).success).toBe(false)
  })
})
